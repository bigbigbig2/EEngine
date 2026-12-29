/**
 * CPU-side per-frame admission, stable face-slot assignment, and transform change tracking
 * for Local Light VSM (PointLight 6-face Cube + SpotLight 1-face Perspective).
 * Zero GPU readback; preserves face indices across frames so static physical pages stay cached.
 */
import type { Light } from "../../light/Light.js";
import type { PointLight } from "../../light/PointLight.js";
import type { SpotLight } from "../../light/SpotLight.js";
import type { SceneLights } from "../../scene/Scene.js";
import {
  buildPointLightFaceViewProjection,
  buildSpotLightViewProjection,
  LOCAL_VSM_FACE_PROJ_WORDS,
  LOCAL_VSM_LIGHT_HEADER_WORDS,
  LOCAL_VSM_LIGHT_TYPE,
  LOCAL_VSM_MAX_FACES,
  LOCAL_VSM_MAX_LIGHTS,
  localVsmFilterModeCode,
  type LocalVsmFilterMode,
} from "../../gpu/GpuLocalVsmAbi.js";

export interface LocalVsmDirectorSettings {
  readonly enabled: boolean;
  /** Keep LOCAL_VSM_RAYTRACED_SHADOW_ID on shadowed Point/Spot lights even when Local VSM rasterization is bypassed (`enabled: false`, e.g. >16 lights routed to CWBVH-8 MegaLightsV2). */
  readonly raytracedShadowsEnabled?: boolean;
  readonly filterMode: LocalVsmFilterMode;
  readonly normalBias: number;
  readonly maxLights?: number;
  readonly maxFaces?: number;
  /** True only for sources with a real current map consumer. Exact shadow IDs remain independent. */
  readonly mapEligible?:(light:Light)=>boolean;
}

export const DEFAULT_LOCAL_VSM_SETTINGS: Readonly<LocalVsmDirectorSettings> = Object.freeze({
  enabled: true,
  filterMode: "soft-pcss",
  normalBias: 1.5,
  maxLights: LOCAL_VSM_MAX_LIGHTS,
  maxFaces: LOCAL_VSM_MAX_FACES,
});

interface TrackedLightState {
  firstFace: number;
  faceCount: number;
  transformGen: number;
  posX: number;
  posY: number;
  posZ: number;
  dirX: number;
  dirY: number;
  dirZ: number;
  near: number;
  far: number;
  angle: number;
  lastFrame: number;
}

export interface LocalVsmFramePlan {
  readonly active: boolean;
  readonly lightCount: number;
  readonly faceCount: number;
  readonly headerWords: Uint32Array<ArrayBuffer>;
  readonly faceWords: Uint32Array<ArrayBuffer>;
  /** Actual LightDatabase distance/radius/coneCos/penumbraCos plus direction.xyz, not projection extents. */
  readonly sourceOptics: Float32Array<ArrayBuffer>;
  readonly unionBoundsMin: readonly [number, number, number];
  readonly unionBoundsMax: readonly [number, number, number];
  readonly staticSceneVersion: number;
  readonly frameSerial: number;
  readonly anyTransformChanged: boolean;
}

const EPS = 1e-5;

function isPointLight(light: Light): light is PointLight {
  return (light as PointLight).isPointLight === true;
}

function isSpotLight(light: Light): light is SpotLight {
  return (light as SpotLight).isSpotLight === true;
}

function hasPositiveRadiance(light: Light): boolean {
  return (
    Number.isFinite(light.intensity) &&
    light.intensity > 0 &&
    (light.color.r > 0 || light.color.g > 0 || light.color.b > 0)
  );
}

function effectiveFarDistance(light: PointLight | SpotLight): number {
  const raw = light.distance;
  if (!Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  // glTF 2.0 / LightDatabase convention: distance === 0 means physically unbounded inverse-square range.
  // Derive a bounded Reverse-Z shadow far plane from intensity (irradiance < 0.002 W/m^2, capped at 250 m).
  if (raw === 0 || raw >= 1e18) {
    return Math.min(250.0, Math.max(24.0, Math.sqrt(Math.max(light.intensity, 1.0) / 0.002)));
  }
  // Physical finite-sphere attenuation ends at center_distance = raw + source radius.
  // Extreme/unbounded sources keep the earlier explicit budgeted VSM domain;
  // other authored finite cutoffs are not silently truncated at 250 m.
  return Math.fround(Math.fround(raw) + Math.fround(Math.max(0.0, light.radius)));
}

function sphereIntersectsFrustum(
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  planes: readonly (readonly [number, number, number, number])[] | undefined
): boolean {
  if (!planes || planes.length === 0) {
    return true;
  }
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i]!;
    if (p[0] * cx + p[1] * cy + p[2] * cz + p[3] < -radius) {
      return false;
    }
  }
  return true;
}

/** Sentinel `_gpu_shadowmap_id` assigned to overflow shadowed Point/Spot lights (>64 Local VSM quota)
 * so LightDatabase preserves `LIGHT_FLAG_CASTS_SHADOW` and MegaLightsV2 routes them to CWBVH-8. */
export const LOCAL_VSM_RAYTRACED_SHADOW_ID = 0x7fffffff;

/**
 * Maintains stable face-slot assignments for shadow-casting local lights so static lights
 * retain cached physical pages across camera motion and dynamic light admission.
 */
export class LocalVsmDirector {
  private readonly tracked = new WeakMap<Light, TrackedLightState>();
  private readonly faceOwner: (Light | null)[] = new Array(LOCAL_VSM_MAX_FACES).fill(null);
  private readonly headerScratch = new Uint32Array(LOCAL_VSM_MAX_LIGHTS * LOCAL_VSM_LIGHT_HEADER_WORDS);
  private readonly headerFloats = new Float32Array(this.headerScratch.buffer);
  private readonly sourceOpticsScratch = new Float32Array(LOCAL_VSM_MAX_LIGHTS * 8);
  private readonly faceScratch = new Uint32Array(LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_PROJ_WORDS);
  private readonly faceFloats = new Float32Array(this.faceScratch.buffer);
  private frameSerial = 0;
  private transformCounter = 1;

  /**
   * Prepare the frame's Local VSM light/face table and write `_gpu_shadowmap_id` on
   * every local light in `lights` BEFORE `GPULightCollection.build()`.
   * Returns `shadowIdsChanged = true` if any light's `_gpu_shadowmap_id` changed.
   */
  prepare(
    lights: SceneLights,
    cameraPosition: readonly [number, number, number],
    staticSceneVersion: number,
    settings: LocalVsmDirectorSettings = DEFAULT_LOCAL_VSM_SETTINGS,
    frustumPlanes?: readonly (readonly [number, number, number, number])[],
    contactChannelByLight?: ReadonlyMap<Light, number>
  ): Readonly<{ plan: LocalVsmFramePlan; shadowIdsChanged: boolean }> {
    this.frameSerial = (this.frameSerial + 1) >>> 0;
    if (this.frameSerial === 0) {
      this.frameSerial = 1;
    }

    const maxLights = Math.min(LOCAL_VSM_MAX_LIGHTS, Math.max(0, settings.maxLights ?? LOCAL_VSM_MAX_LIGHTS));
    const maxFaces = Math.min(LOCAL_VSM_MAX_FACES, Math.max(0, settings.maxFaces ?? LOCAL_VSM_MAX_FACES));

    interface Candidate {
      light: PointLight | SpotLight;
      type: "point" | "spot";
      faceCount: number;
      pos: readonly [number, number, number];
      dir: readonly [number, number, number];
      near: number;
      far: number;
      angle: number;
      radius: number;
      score: number;
    }

    const candidates: Candidate[] = [];
    let shadowIdsChanged = false;

    const incumbentLights = new Set<Light>();
    for (let f = 0; f < maxFaces; f++) {
      const owner = this.faceOwner[f];
      if (owner !== null && owner !== undefined) {
        incumbentLights.add(owner);
      }
    }

    if (settings.enabled && maxLights > 0 && maxFaces > 0) {
      for (const light of lights.elements) {
        if (!light.casts_shadow || !hasPositiveRadiance(light) || settings.mapEligible?.(light)===false) {
          continue;
        }
        const point = isPointLight(light);
        const spot = !point && isSpotLight(light);
        // Card H2 Pillar 2: retire 158 deg fake pinhole RectAreaLight Local VSM branch.
        // Single/double-sided RectAreaLights route natively to Heitz GGX VNDF split-lobe MegaLights.
        if (!point && !spot) {
          continue;
        }
        const far = effectiveFarDistance(light);
        if (far <= 0.05) {
          continue;
        }
        const wm = light.worldMatrix;
        const px = wm[12]!;
        const py = wm[13]!;
        const pz = wm[14]!;
        if (!sphereIntersectsFrustum(px, py, pz, far, frustumPlanes)) {
          continue;
        }
        const dx = px - cameraPosition[0];
        const dy = py - cameraPosition[1];
        const dz = pz - cameraPosition[2];
        const dist2 = Math.max(0.25, dx * dx + dy * dy + dz * dz);
        const lum = Math.max(0.01, light.intensity);
        // 25% incumbent hysteresis prevents shadow face-slot thrashing while roaming past dense streetlights.
        const hysteresis = incumbentLights.has(light) ? 1.25 : 1.0;
        const score = ((lum * Math.min(far, 40.0)) / dist2) * hysteresis;
        const fwd = spot ? light.forward : null;
        const near = Math.max(0.05, Math.min(far * 0.25, light.near_clip_distance > 0 ? light.near_clip_distance : 0.08));
        const shadowAngle = spot ? light.angle : Math.PI * 0.5;
        const shadowRadius = Math.max(0.02, light.radius);
        candidates.push({
          light,
          type: point ? "point" : "spot",
          faceCount: point ? 6 : 1,
          pos: [px, py, pz],
          dir: fwd ? [fwd.x, fwd.y, fwd.z] : [0, -1, 0],
          near,
          far,
          angle: shadowAngle,
          radius: shadowRadius,
          score,
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    const admitted = new Map<Light, { candidate: Candidate; lightIndex: number; firstFace: number }>();
    const desiredSet = new Set<Light>();
    let totalFaces = 0;
    for (const c of candidates) {
      if (desiredSet.size >= maxLights || totalFaces + c.faceCount > maxFaces) {
        continue;
      }
      desiredSet.add(c.light);
      totalFaces += c.faceCount;
    }

    // Evict face owners that are no longer admitted so slots can be reused deterministically.
    for (let f = 0; f < maxFaces; f++) {
      const owner = this.faceOwner[f];
      if (owner !== null && owner !== undefined && !desiredSet.has(owner)) {
        this.faceOwner[f] = null;
      }
    }

    let highestFace = 0;
    let lightIndex = 0;
    let anyTransformChanged = false;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    const filterCode = localVsmFilterModeCode(settings.filterMode);

    this.headerScratch.fill(0);
    this.faceScratch.fill(0);

    for (const c of candidates) {
      if (!desiredSet.has(c.light)) {
        continue;
      }
      let state = this.tracked.get(c.light);
      let firstFace = -1;
      if (
        state &&
        state.faceCount === c.faceCount &&
        state.firstFace >= 0 &&
        state.firstFace + c.faceCount <= maxFaces
      ) {
        let stillOwned = true;
        for (let k = 0; k < c.faceCount; k++) {
          if (this.faceOwner[state.firstFace + k] !== c.light) {
            stillOwned = false;
            break;
          }
        }
        if (stillOwned) {
          firstFace = state.firstFace;
        }
      }
      if (firstFace < 0) {
        firstFace = this.allocateContiguousFaces(c.light, c.faceCount, maxFaces);
      }
      if (firstFace < 0) {
        continue;
      }

      const moved =
        !state ||
        state.firstFace !== firstFace ||
        state.faceCount !== c.faceCount ||
        Math.abs(state.posX - c.pos[0]) > EPS ||
        Math.abs(state.posY - c.pos[1]) > EPS ||
        Math.abs(state.posZ - c.pos[2]) > EPS ||
        Math.abs(state.dirX - c.dir[0]) > EPS ||
        Math.abs(state.dirY - c.dir[1]) > EPS ||
        Math.abs(state.dirZ - c.dir[2]) > EPS ||
        Math.abs(state.near - c.near) > EPS ||
        Math.abs(state.far - c.far) > EPS ||
        Math.abs(state.angle - c.angle) > EPS;

      if (!state) {
        this.transformCounter = (this.transformCounter + 1) >>> 0 || 1;
        state = {
          firstFace,
          faceCount: c.faceCount,
          transformGen: this.transformCounter,
          posX: c.pos[0],
          posY: c.pos[1],
          posZ: c.pos[2],
          dirX: c.dir[0],
          dirY: c.dir[1],
          dirZ: c.dir[2],
          near: c.near,
          far: c.far,
          angle: c.angle,
          lastFrame: this.frameSerial,
        };
        this.tracked.set(c.light, state);
        anyTransformChanged = true;
      } else {
        if (moved) {
          this.transformCounter = (this.transformCounter + 1) >>> 0 || 1;
          state.transformGen = this.transformCounter;
          state.firstFace = firstFace;
          state.faceCount = c.faceCount;
          state.posX = c.pos[0];
          state.posY = c.pos[1];
          state.posZ = c.pos[2];
          state.dirX = c.dir[0];
          state.dirY = c.dir[1];
          state.dirZ = c.dir[2];
          state.near = c.near;
          state.far = c.far;
          state.angle = c.angle;
          anyTransformChanged = true;
        }
        state.lastFrame = this.frameSerial;
      }

      const idx = lightIndex++;
      admitted.set(c.light, { candidate: c, lightIndex: idx, firstFace });
      highestFace = Math.max(highestFace, firstFace + c.faceCount);

      minX = Math.min(minX, c.pos[0] - c.far);
      minY = Math.min(minY, c.pos[1] - c.far);
      minZ = Math.min(minZ, c.pos[2] - c.far);
      maxX = Math.max(maxX, c.pos[0] + c.far);
      maxY = Math.max(maxY, c.pos[1] + c.far);
      maxZ = Math.max(maxZ, c.pos[2] + c.far);

      // Pack LocalVsmLightHeader (8 words)
      const hBase = idx * LOCAL_VSM_LIGHT_HEADER_WORDS;
      const contactCh = contactChannelByLight?.get(c.light) ?? 0xff;
      const typeCode = c.type === "point" ? LOCAL_VSM_LIGHT_TYPE.point : LOCAL_VSM_LIGHT_TYPE.spot;
      const movedFlag = moved ? 1 << 16 : 0;
      this.headerScratch[hBase + 0] = firstFace >>> 0;
      this.headerScratch[hBase + 1] = c.faceCount >>> 0;
      this.headerScratch[hBase + 2] = filterCode >>> 0;
      this.headerScratch[hBase + 3] = ((contactCh & 0xff) | ((typeCode & 0xff) << 8) | movedFlag) >>> 0;
      this.headerFloats[hBase + 4] = c.near;
      this.headerFloats[hBase + 5] = c.far;
      this.headerFloats[hBase + 6] = c.radius;
      this.headerFloats[hBase + 7] = settings.normalBias;
      const source = c.light as PointLight | SpotLight;
      const sourceSpot = c.type === "spot" ? source as SpotLight : null;
      this.sourceOpticsScratch.set([
        source.distance, source.radius,
        sourceSpot ? Math.cos(sourceSpot.angle) : -2.0,
        sourceSpot ? Math.cos(sourceSpot.angle * (1 - sourceSpot.penumbra)) : -2.0,
        c.dir[0], c.dir[1], c.dir[2], 0.0,
      ], idx * 8);

      // Pack LocalVsmFaceProjection (24 words per face)
      for (let f = 0; f < c.faceCount; f++) {
        const faceIdx = firstFace + f;
        const fBase = faceIdx * LOCAL_VSM_FACE_PROJ_WORDS;
        if (c.type === "point") {
          buildPointLightFaceViewProjection(c.pos, f, c.near, c.far, this.faceFloats, fBase);
        } else {
          buildSpotLightViewProjection(c.pos, c.dir, c.angle, c.near, c.far, this.faceFloats, fBase);
        }
        this.faceFloats[fBase + 16] = c.pos[0];
        this.faceFloats[fBase + 17] = c.pos[1];
        this.faceFloats[fBase + 18] = c.pos[2];
        this.faceFloats[fBase + 19] = c.far;
        this.faceScratch[fBase + 20] = idx >>> 0;
        this.faceScratch[fBase + 21] = f >>> 0;
        this.faceScratch[fBase + 22] = state.transformGen >>> 0;
        this.faceScratch[fBase + 23] = staticSceneVersion >>> 0;
      }
    }

    // Update `_gpu_shadowmap_id` on every local light deterministically before GPULightCollection.build().
    // RectAreaLights always receive -1 (routed to Heitz GGX VNDF split-lobe MegaLights).
    // Overflow shadowed Point/Spot lights receive LOCAL_VSM_RAYTRACED_SHADOW_ID when Local VSM is active
    // so LightDatabase retains LIGHT_FLAG_CASTS_SHADOW and MegaLightsV2 traces them via CWBVH-8.
    for (const light of lights.elements) {
      const entry = admitted.get(light);
      let nextId = entry ? entry.lightIndex : -1;
      if (
        !entry &&
        (settings.enabled || settings.raytracedShadowsEnabled === true) &&
        light.casts_shadow &&
        hasPositiveRadiance(light) &&
        (isPointLight(light) || isSpotLight(light))
      ) {
        nextId = LOCAL_VSM_RAYTRACED_SHADOW_ID;
      }
      if (light._gpu_shadowmap_id !== nextId) {
        light._gpu_shadowmap_id = nextId;
        shadowIdsChanged = true;
      }
    }

    const active = lightIndex > 0 && highestFace > 0;
    const plan: LocalVsmFramePlan = {
      active,
      lightCount: lightIndex,
      faceCount: highestFace,
      headerWords: this.headerScratch,
      faceWords: this.faceScratch,
      sourceOptics: this.sourceOpticsScratch,
      unionBoundsMin: active ? [minX, minY, minZ] : [0, 0, 0],
      unionBoundsMax: active ? [maxX, maxY, maxZ] : [0, 0, 0],
      staticSceneVersion: staticSceneVersion >>> 0,
      frameSerial: this.frameSerial,
      anyTransformChanged,
    };
    return { plan, shadowIdsChanged };
  }

  reset(): void {
    this.faceOwner.fill(null);
    this.transformCounter = (this.transformCounter + 1) >>> 0 || 1;
  }

  private allocateContiguousFaces(light: Light, count: number, maxFaces: number): number {
    for (let start = 0; start + count <= maxFaces; start++) {
      let free = true;
      for (let k = 0; k < count; k++) {
        if (this.faceOwner[start + k] !== null) {
          free = false;
          start += k;
          break;
        }
      }
      if (free) {
        for (let k = 0; k < count; k++) {
          this.faceOwner[start + k] = light;
        }
        return start;
      }
    }
    return -1;
  }
}
