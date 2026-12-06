import path from "node:path";

/**
 * Authoritative registry of Tier 1 (WGSL shader generators) and Tier 2
 * (self-contained independent effect passes) hot-swap boundary modules.
 *
 * Graph-Cut Invariant:
 * Any modified file whose upward importer paths in Vite's live moduleGraph are
 * completely intercepted by these boundary modules can be hot-swapped in place
 * without reloading the page or recreating resident scene geometry / VT caches.
 * Any upward path that bypasses all boundaries (e.g., leaking into RendererCore,
 * FrameGraph, GpuRenderWorld, GPU ABI, Residency, or example entrypoints)
 * automatically triggers a safe state-preserving full reload.
 */
export const HOTSWAP_BOUNDARIES = Object.freeze([
  // Tier 2 — Renderer-level independent passes
  {
    id: "surface-present",
    tier: 2,
    relPath: "engine/src/render/surface/SurfacePresentPass.ts",
    exportName: "SurfacePresentPass",
    label: "SurfacePresentPass (Display / Tonemap / LUT / Film Finish)"
  },
  {
    id: "bloom",
    tier: 2,
    relPath: "engine/src/render/passes/BloomPass.ts",
    exportName: "BloomPass",
    label: "BloomPass (Bloom / Lens Flare)"
  },
  {
    id: "local-exposure",
    tier: 2,
    relPath: "engine/src/render/post/LocalExposurePass.ts",
    exportName: "LocalExposurePass",
    label: "LocalExposurePass"
  },
  {
    id: "dof",
    tier: 2,
    relPath: "engine/src/render/post/DiaphragmDofPass.ts",
    exportName: "DiaphragmDofPass",
    label: "DiaphragmDofPass"
  },
  {
    id: "motion-blur",
    tier: 2,
    relPath: "engine/src/render/post/MotionBlurPass.ts",
    exportName: "MotionBlurPass",
    label: "MotionBlurPass"
  },
  {
    id: "environment-resolve",
    tier: 2,
    relPath: "engine/src/render/passes/EnvironmentResolvePass.ts",
    exportName: "EnvironmentResolvePass",
    label: "EnvironmentResolvePass"
  },
  {
    id: "render-debug-view",
    tier: 2,
    relPath: "engine/src/render/passes/RenderDebugViewPass.ts",
    exportName: "RenderDebugViewPass",
    label: "RenderDebugViewPass"
  },
  {
    id: "bend-sss",
    tier: 2,
    relPath: "engine/src/render/lighting/BendScreenSpaceShadowsPass.ts",
    exportName: "BendScreenSpaceShadowsPass",
    label: "BendScreenSpaceShadowsPass"
  },
  {
    id: "xegtao-prep",
    tier: 2,
    relPath: "engine/src/render/ao/XeGtaoPreparationPass.ts",
    exportName: "XeGtaoPreparationPass",
    label: "XeGtaoPreparationPass"
  },
  {
    id: "xegtao-main",
    tier: 2,
    relPath: "engine/src/render/ao/XeGtaoMainPass.ts",
    exportName: "XeGtaoMainPass",
    label: "XeGtaoMainPass"
  },
  {
    id: "xegtao-filter",
    tier: 2,
    relPath: "engine/src/render/ao/XeGtaoFilterPass.ts",
    exportName: "XeGtaoFilterPass",
    label: "XeGtaoFilterPass"
  },

  // Tier 2 — Per-View independent effect passes (ViewRenderState)
  {
    id: "xegtao-temporal",
    tier: 2,
    relPath: "engine/src/render/ao/XeGtaoTemporal.ts",
    exportName: "XeGtaoTemporal",
    label: "XeGtaoTemporal"
  },
  {
    id: "fog",
    tier: 2,
    relPath: "engine/src/render/environment/FogView.ts",
    exportName: "FogView",
    label: "FogView (Height / Volumetric Fog)"
  },
  {
    id: "light-shafts",
    tier: 2,
    relPath: "engine/src/render/environment/LightShaftsPass.ts",
    exportName: "LightShaftsPass",
    label: "LightShaftsPass"
  },
  {
    id: "clouds",
    tier: 2,
    relPath: "engine/src/render/environment/CloudView.ts",
    exportName: "CloudView",
    label: "CloudView (Volumetric Clouds)"
  },
  {
    id: "atmosphere-view",
    tier: 2,
    relPath: "engine/src/render/environment/AtmosphereView.ts",
    exportName: "AtmosphereView",
    label: "AtmosphereView (Sky / Sun / Celestial)"
  },

  // Tier 2 — NativeSurface decoupled lighting sub-passes
  {
    id: "opaque-directional",
    tier: 2,
    relPath: "engine/src/render/lighting/OpaqueDirectionalLightPass.ts",
    exportName: "OpaqueDirectionalLightPass",
    label: "OpaqueDirectionalLightPass"
  },
  {
    id: "opaque-deferred",
    tier: 2,
    relPath: "engine/src/render/lighting/OpaqueDeferredLightingPass.ts",
    exportName: "OpaqueDeferredLightingPass",
    label: "OpaqueDeferredLightingPass"
  },

  // Tier 1 — NativeSurface & Transparency material WGSL generators
  {
    id: "native-surface-shaders",
    tier: 1,
    relPath: "engine/src/shaders/native/native_surface.ts",
    exportName: "nativeSurfacePublicationDescriptors",
    label: "NativeSurface Material WGSL (Opaque ExecutionBins)"
  },
  {
    id: "native-transparency-shaders",
    tier: 1,
    relPath: "engine/src/shaders/native/native_transparency.ts",
    exportName: "nativeTransparencyDescriptor",
    label: "NativeTransparency Material WGSL"
  }
]);

const BOUNDARY_BY_KEY = new Map(
  HOTSWAP_BOUNDARIES.map((entry) => [entry.relPath.toLowerCase(), entry])
);

/**
 * Audited static-binding / barrel-reexport edges where an outer core file only
 * imports fixed ABI binding numbers or re-exports helpers (never compiles WGSL).
 * Changing actual GPU ABI binding numbers or struct sizes belongs to Tier 4
 * and should use --full-reload.
 */
const ALLOWED_STATIC_IMPORTER_EDGES = new Map([
  [
    "engine/src/shaders/native/native_surface_lighting.ts",
    new Set(["engine/src/render/program/frameprogramlowering.ts"])
  ],
  [
    "engine/src/shaders/opaque_deferred_lighting.ts",
    new Set([
      "engine/src/render/program/frameprogramlowering.ts",
      "engine/src/render/surface/nativesurface.ts"
    ])
  ],
  [
    "engine/src/shaders/opaque_directional_light.ts",
    new Set([
      "engine/src/render/program/frameprogramlowering.ts",
      "engine/src/render/surface/nativesurface.ts"
    ])
  ],
  [
    "engine/src/shaders/native/native_surface_weather.ts",
    new Set(["engine/src/render/surface/nativesurface.ts"])
  ]
]);

export function normalizeRepoRelPath(filePath, repoRoot) {
  if (!filePath || typeof filePath !== "string") {
    return null;
  }
  const clean = filePath.split("?")[0].split("#")[0];
  let rel = clean;
  if (repoRoot && path.isAbsolute(clean)) {
    rel = path.relative(repoRoot, clean);
  }
  rel = rel.replaceAll("\\", "/").replace(/^\.\//, "");
  if (rel.startsWith("../")) {
    return null;
  }
  return rel;
}

export function lookupBoundary(relPath) {
  if (!relPath) {
    return null;
  }
  return BOUNDARY_BY_KEY.get(relPath.toLowerCase()) ?? null;
}

function isAllowedStaticEdge(childRel, parentRel) {
  const childKey = childRel.toLowerCase();
  const parentKey = parentRel.toLowerCase();
  // Top-level engine barrel re-exports shader constants/helpers without compiling pipelines.
  if (parentKey === "engine/src/index.ts" && childKey.startsWith("engine/src/shaders/")) {
    return true;
  }
  const allowed = ALLOWED_STATIC_IMPORTER_EDGES.get(childKey);
  return Boolean(allowed && allowed.has(parentKey));
}

/**
 * Pure Boundary-Cut BFS planner over Vite's live module dependency graph.
 *
 * @param {object} options
 * @param {readonly string[]} options.changedFiles - Repo-relative or absolute paths of modified files.
 * @param {(relPath: string) => Iterable<string>} options.getImporters - Direct importers in Vite moduleGraph.
 * @param {string} [options.repoRoot]
 * @returns {{
 *   mode: "noop" | "hot-swap" | "full-reload",
 *   tier: 0 | 1 | 2 | 3,
 *   changedFiles: string[],
 *   targets: Array<{ id: string, tier: number, relPath: string, exportName: string, label: string }>,
 *   invalidateFiles: string[],
 *   leaks: Array<{ changedFile: string, leakedAt: string, reason: string }>,
 *   fallbackReason: string | null
 * }}
 */
export function planHotSwap({ changedFiles, getImporters, repoRoot = "" }) {
  const normalizedChanged = [];
  const seenChanged = new Set();
  for (const raw of changedFiles ?? []) {
    const rel = normalizeRepoRelPath(raw, repoRoot);
    if (!rel) {
      continue;
    }
    const key = rel.toLowerCase();
    if (!seenChanged.has(key)) {
      seenChanged.add(key);
      normalizedChanged.push(rel);
    }
  }

  if (normalizedChanged.length === 0) {
    return {
      mode: "noop",
      tier: 0,
      changedFiles: [],
      targets: [],
      invalidateFiles: [],
      leaks: [],
      fallbackReason: null
    };
  }

  const hitTargets = new Map();
  const invalidateByKey = new Map();
  const leaks = [];

  for (const startRel of normalizedChanged) {
    const directBoundary = lookupBoundary(startRel);
    if (directBoundary) {
      hitTargets.set(directBoundary.id, directBoundary);
      invalidateByKey.set(directBoundary.relPath.toLowerCase(), directBoundary.relPath);
      continue;
    }

    // BFS upward through importers until every path either hits a Boundary Module
    // (safe cut) or leaks into a non-boundary root (requires full reload).
    const visited = new Set([startRel.toLowerCase()]);
    const queue = [startRel];
    const localInvalidate = [startRel];
    let hitAnyBoundary = false;

    while (queue.length > 0) {
      const current = queue.shift();
      const rawImporters = [...(getImporters(current) ?? [])];
      const importers = [];
      for (const imp of rawImporters) {
        const relImp = normalizeRepoRelPath(imp, repoRoot);
        if (relImp) {
          importers.push(relImp);
        }
      }

      if (importers.length === 0) {
        leaks.push({
          changedFile: startRel,
          leakedAt: current,
          reason:
            current.toLowerCase() === startRel.toLowerCase()
              ? `File '${startRel}' is not intercepted by any hot-swap boundary (not a registered pass/shader or not imported through one).`
              : `Dependency chain from '${startRel}' reached non-swappable root '${current}'.`
        });
        continue;
      }

      for (const parent of importers) {
        if (isAllowedStaticEdge(current, parent)) {
          continue;
        }
        const boundary = lookupBoundary(parent);
        if (boundary) {
          hitAnyBoundary = true;
          hitTargets.set(boundary.id, boundary);
          localInvalidate.push(boundary.relPath);
          continue;
        }
        const parentKey = parent.toLowerCase();
        if (!visited.has(parentKey)) {
          visited.add(parentKey);
          localInvalidate.push(parent);
          queue.push(parent);
        }
      }
    }

    if (hitAnyBoundary) {
      for (const rel of localInvalidate) {
        invalidateByKey.set(rel.toLowerCase(), rel);
      }
    }
  }

  const targets = [...hitTargets.values()].sort((a, b) => a.id.localeCompare(b.id));
  const invalidateFiles = [...invalidateByKey.values()];

  if (leaks.length > 0) {
    const uniqueLeakTargets = [...new Set(leaks.map((l) => l.leakedAt))];
    return {
      mode: "full-reload",
      tier: 3,
      changedFiles: normalizedChanged,
      targets,
      invalidateFiles,
      leaks,
      fallbackReason: `Modified code affects non-swappable core/runtime module(s): ${uniqueLeakTargets.slice(0, 5).join(", ")}`
    };
  }

  if (targets.length === 0) {
    return {
      mode: "full-reload",
      tier: 3,
      changedFiles: normalizedChanged,
      targets: [],
      invalidateFiles: [],
      leaks: [
        {
          changedFile: normalizedChanged[0],
          leakedAt: normalizedChanged[0],
          reason: "No hot-swap boundary targets matched the modified file(s)."
        }
      ],
      fallbackReason: "No hot-swap boundary targets matched the modified file(s)."
    };
  }

  const maxTier = targets.reduce((acc, t) => Math.max(acc, t.tier), 1);
  return {
    mode: "hot-swap",
    tier: maxTier,
    changedFiles: normalizedChanged,
    targets,
    invalidateFiles,
    leaks: [],
    fallbackReason: null
  };
}
