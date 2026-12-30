/**
 * CPU-side per-frame admission, stable face-slot assignment, and transform change tracking
 * for Local Light VSM (PointLight 6-face Cube + SpotLight 1-face Perspective).
 * Zero GPU readback; preserves face indices across frames so static physical pages stay cached.
 */
import type { Light } from "../../light/Light.js";
import type { PointLight } from "../../light/PointLight.js";
import type { RectAreaLight } from "../../light/RectAreaLight.js";
import type { SpotLight } from "../../light/SpotLight.js";
import type { SceneLights } from "../../scene/Scene.js";
import {
  buildLocalVsmViewProjection,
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

function isRectAreaLight(light: Light): light is RectAreaLight {
  return (light as RectAreaLight).isRectAreaLight === true;
}

function hasPositiveRadiance(light: Light): boolean {
  return (
    Number.isFinite(light.intensity) &&
    light.intensity > 0 &&
    (light.color.r > 0 || light.color.g > 0 || light.color.b > 0)
  );
}

function effectiveFarDistance(light: PointLight | SpotLight | RectAreaLight): number {
  const raw = light.distance;
  if (!Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  // glTF 2.0 / LightDatabase convention: distance === 0 means physically unbounded inverse-square range.
  // Derive a bounded Reverse-Z shadow far plane from intensity (irradiance < 0.002 W/m^2, capped at 250 m).
  if (raw === 0 || raw >= 1e18) {
    return Math.min(250.0, Math.max(24.0, Math.sqrt(Math.max(light.intensity, 1.0) / 0.002)));
  }
  const rad = isRectAreaLight(light)
    ? Math.hypot(light.width * 0.5, light.height * 0.5)
    : Math.max(0.0, light.radius);
  return Math.fround(Math.fround(raw) + Math.fround(rad));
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
      light: PointLight | SpotLight | RectAreaLight;
      type: "point" | "spot" | "rect";
      faceCount: number;
      pos: readonly [number, number, number];
      dir: readonly [number, number, number];
      up?: readonly [number, number, number];
      majorAxis?: readonly [number, number, number];
      majorHalf?: number;
      dBack?: number;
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
        const rect = !point && !spot && isRectAreaLight(light) && !light.twoSided;
        if (!point && !spot && !rect) {
          continue;
        }
        const far = effectiveFarDistance(light as PointLight | SpotLight | RectAreaLight);
        if (far <= 0.05) {
          continue;
        }
        const wm = light.worldMatrix;
        const px = wm[12]!;
        const py = wm[13]!;
        const pz = wm[14]!;
        if (!sphereIntersectsFrustum(px, py, pz, far + (rect ? Math.hypot((light as RectAreaLight).width * 0.5, (light as RectAreaLight).height * 0.5) : 0), frustumPlanes)) {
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
        if (rect) {
          const rl = light as RectAreaLight;
          let fdx = wm[8]!, fdy = wm[9]!, fdz = wm[10]!;
          const fdLen = Math.hypot(fdx, fdy, fdz);
          if (fdLen > 1e-6) { fdx /= fdLen; fdy /= fdLen; fdz /= fdLen; } else { fdx = 0; fdy = -1; fdz = 0; }
          let rx = wm[0]!, ry = wm[1]!, rz = wm[2]!;
          const rDot = rx * fdx + ry * fdy + rz * fdz;
          rx -= fdx * rDot; ry -= fdy * rDot; rz -= fdz * rDot;
          let rLen = Math.hypot(rx, ry, rz);
          if (rLen <= 1e-6) {
            if (Math.abs(fdx) < 0.9) { rx = 1 - fdx * fdx; ry = -fdx * fdy; rz = -fdx * fdz; }
            else { rx = -fdy * fdx; ry = 1 - fdy * fdy; rz = -fdy * fdz; }
            rLen = Math.hypot(rx, ry, rz) || 1;
          }
          rx /= rLen; ry /= rLen; rz /= rLen;
          const ux = fdy * rz - fdz * ry;
          const uy = fdz * rx - fdx * rz;
          const uz = fdx * ry - fdy * rx;
          const wLen = Math.max(1e-3, rl.width);
          const hLen = Math.max(1e-3, rl.height);
          const wideX = wLen >= hLen;
          const majorLen = wideX ? wLen : hLen;
          const minorLen = wideX ? hLen : wLen;
          const faceCount = Math.min(2, Math.max(1, Math.round(majorLen / Math.max(2.8 * minorLen, 2.8))));
          const majorHalf = majorLen * 0.5;
          const subR = Math.hypot(majorHalf / faceCount, minorLen * 0.5);
          const fovHalf = 1.32; // ~151 deg FOV covers full adjacent room walls while keeping crisp ~2 cm shadow texels
          const narrowFixture = minorLen < 0.25;
          const dBack = narrowFixture ? Math.max(0.05, minorLen * 0.45) : Math.max(0.35, subR * 0.30);
          const near = dBack + (narrowFixture ? 0.005 : 0.02);
          const rectFar = far + dBack;
          const shadowRadius = Math.max(0.18, Math.min(0.65, subR * 0.55));
          candidates.push({
            light: rl,
            type: "rect",
            faceCount,
            pos: [px, py, pz],
            dir: [fdx, fdy, fdz],
            up: [ux, uy, uz],
            majorAxis: wideX ? [rx, ry, rz] : [ux, uy, uz],
            majorHalf,
            dBack,
            near,
            far: rectFar,
            angle: fovHalf,
            radius: shadowRadius,
            score,
          });
          continue;
        }
        const psLight = light as PointLight | SpotLight;
        const fwd = spot ? (psLight as SpotLight).forward : null;
        const near = Math.max(0.05, Math.min(far * 0.25, psLight.near_clip_distance > 0 ? psLight.near_clip_distance : 0.08));
        const shadowAngle = spot ? (psLight as SpotLight).angle : Math.PI * 0.5;
        const shadowRadius = Math.max(0.02, psLight.radius);
        candidates.push({
          light: psLight,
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
      const typeCode =
        c.type === "point"
          ? LOCAL_VSM_LIGHT_TYPE.point
          : c.type === "spot"
            ? LOCAL_VSM_LIGHT_TYPE.spot
            : LOCAL_VSM_LIGHT_TYPE.rect;
      const movedFlag = moved ? 1 << 16 : 0;
      this.headerScratch[hBase + 0] = firstFace >>> 0;
      this.headerScratch[hBase + 1] = c.faceCount >>> 0;
      this.headerScratch[hBase + 2] = filterCode >>> 0;
      this.headerScratch[hBase + 3] = ((contactCh & 0xff) | ((typeCode & 0xff) << 8) | movedFlag) >>> 0;
      this.headerFloats[hBase + 4] = c.near;
      this.headerFloats[hBase + 5] = c.far;
      this.headerFloats[hBase + 6] = c.radius;
      this.headerFloats[hBase + 7] = settings.normalBias;
      if (c.type === "rect") {
        const rl = c.light as RectAreaLight;
        this.sourceOpticsScratch.set([
          rl.distance, c.majorHalf ?? 0.5,
          -2.0, -2.0,
          c.dir[0], c.dir[1], c.dir[2], 0.0,
        ], idx * 8);
      } else {
        const source = c.light as PointLight | SpotLight;
        const sourceSpot = c.type === "spot" ? source as SpotLight : null;
        this.sourceOpticsScratch.set([
          source.distance, source.radius,
          sourceSpot ? Math.cos(sourceSpot.angle) : -2.0,
          sourceSpot ? Math.cos(sourceSpot.angle * (1 - sourceSpot.penumbra)) : -2.0,
          c.dir[0], c.dir[1], c.dir[2], 0.0,
        ], idx * 8);
      }

      // Pack LocalVsmFaceProjection (24 words per face)
      for (let f = 0; f < c.faceCount; f++) {
        const faceIdx = firstFace + f;
        const fBase = faceIdx * LOCAL_VSM_FACE_PROJ_WORDS;
        let faceEye: readonly [number, number, number] = c.pos;
        if (c.type === "point") {
          buildPointLightFaceViewProjection(c.pos, f, c.near, c.far, this.faceFloats, fBase);
        } else if (c.type === "spot") {
          buildSpotLightViewProjection(c.pos, c.dir, c.angle, c.near, c.far, this.faceFloats, fBase);
        } else {
          const major = c.majorAxis ?? [1, 0, 0];
          const majorHalf = c.majorHalf ?? 0.5;
          const dBack = c.dBack ?? 0.14;
          const tShift = ((2 * (f + 0.5)) / c.faceCount - 1) * majorHalf;
          faceEye = [
            c.pos[0] + major[0] * tShift - c.dir[0] * dBack,
            c.pos[1] + major[1] * tShift - c.dir[1] * dBack,
            c.pos[2] + major[2] * tShift - c.dir[2] * dBack,
          ];
          buildLocalVsmViewProjection(faceEye, c.dir, c.up ?? [0, 1, 0], c.angle * 2.0, c.near, c.far, this.faceFloats, fBase);
        }
        this.faceFloats[fBase + 16] = faceEye[0];
        this.faceFloats[fBase + 17] = faceEye[1];
        this.faceFloats[fBase + 18] = faceEye[2];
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
