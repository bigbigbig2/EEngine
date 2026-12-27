import { DEMO_CAPTURE_BUDGET } from "../../shared/devtools-host.ts";
import { runExampleApp } from "../../shared/example-app.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { createHelloStandardScene, HELLO_STANDARD_VIEWS } from "./scene.ts";

/**
 * EEngine Golden Quickstart · Standard Pipeline (`preset: "standard"`).
 * Loads prebaked offline AssetRelease PBR materials (zero online procedural GPU bake or readback)
 * inside "Atelier Lumière" — a 360° modernist architectural light atrium & reflection cloister.
 */
runExampleApp({
  id: "hello-standard",
  title: "Hello Standard · 现代清水石材艺术中庭标准全栈范例",
  mode: "procedural",
  renderer: async (query) => {
    const cap = query.get("ecp") === "1" ? query.get("transportBudgetBytes") : null;
    const captureEnabled = query.get("ecp") === "1" || query.get("devtools") !== "0";
    return {
      preset: "standard",
      ...(captureEnabled ? { devtoolsBudget: DEMO_CAPTURE_BUDGET } : {}),
      ...(cap === null ? {} : { vramGovernor: { budgetBytes: Number(cap) } }),
      imageTextureKernels: await exampleImageKernels()
    };
  },
  camera: {
    near: 0.05,
    far: 320,
    fovDegrees: 44,
    position: HELLO_STANDARD_VIEWS.atrium!.position,
    target: HELLO_STANDARD_VIEWS.atrium!.target
  },
  controls: {
    kind: "orbit",
    enableDamping: true,
    dampingFactor: 0.08,
    minDistance: 1.5,
    maxDistance: 22,
    maxPolarAngle: Math.PI * 0.56
  },
  views: HELLO_STANDARD_VIEWS,
  defaultView: "atrium",
  panel: {
    subtitle: "Standard Pipeline · 0.67× Native TSR v2",
    defaultDirectory: "场景",
    postProcess: true
  },
  async setup({ query, panel, setPhase }) {
    setPhase("加载离线首屏 PBR 材质发布包…");
    const releaseParam = query.get("release") ?? undefined;
    const {
      scene,
      updateAnimation,
      setSunAngles,
      setClouds,
      bakeSummary,
      releaseSummary,
      dispose: disposeSceneRelease
    } = await createHelloStandardScene(releaseParam ? { releaseUrl: releaseParam } : undefined);

    const bootDusk = query.get("view") === "dusk";
    let animateSculpture = true;
    let sunElevation = bootDusk ? 8 : 44;
    let sunAzimuth = bootDusk ? 64 : 32;
    let cloudsEnabled = false;
    let cloudCoverage = 0.38;
    if (bootDusk) {
      setSunAngles(sunElevation, sunAzimuth);
    }

    const applyLighting = () => {
      setSunAngles(sunElevation, sunAzimuth);
      panel?.invalidate();
    };

    if (panel) {
      const folder = panel.group("场景", "中庭天窗光影与装置控制", true);
      panel.bind(folder, {
        label: "太阳高度角 (°)",
        read: () => sunElevation,
        write: (v) => {
          sunElevation = v;
          setSunAngles(sunElevation, sunAzimuth);
        },
        options: { min: 4, max: 78, step: 1 }
      });
      panel.bind(folder, {
        label: "太阳方位角 (°)",
        read: () => sunAzimuth,
        write: (v) => {
          sunAzimuth = v;
          setSunAngles(sunElevation, sunAzimuth);
        },
        options: { min: -180, max: 180, step: 2 }
      });
      panel.bind(folder, {
        label: "天窗体积云",
        read: () => cloudsEnabled,
        write: (v) => {
          cloudsEnabled = v;
          setClouds(cloudsEnabled, cloudCoverage);
        }
      });
      panel.bind(folder, {
        label: "云量覆盖率",
        read: () => cloudCoverage,
        write: (v) => {
          cloudCoverage = v;
          setClouds(cloudsEnabled, cloudCoverage);
        },
        options: { min: 0.0, max: 0.85, step: 0.02 }
      });
      panel.bind(folder, {
        label: "动态青铜悬浮雕塑（检验 TSR）",
        read: () => animateSculpture,
        write: (v) => {
          animateSculpture = v;
        }
      });
    }

    return {
      scene,
      framing: () => ({ center: [0, 3.2, -3.0], radius: 13.5 }),
      report: () => ({
        proceduralBakeMs: bakeSummary.bakeMs,
        proceduralTextures: bakeSummary.textureCount,
        onlineBakeUsed: releaseSummary.onlineBakeUsed,
        releaseId: releaseSummary.releaseId,
        releaseLoadMs: Number(releaseSummary.loadMs.toFixed(2)),
        releaseRangeReads: releaseSummary.rangeReads,
        releaseFetchedBytes: releaseSummary.fetchedBytes
      }),
      onDispose: disposeSceneRelease,
      onSelectView(viewId) {
        if (viewId === "dusk") {
          sunElevation = 8;
          sunAzimuth = 64;
          applyLighting();
        } else if (sunElevation < 16) {
          sunElevation = 44;
          sunAzimuth = 32;
          applyLighting();
        }
      },
      applyWorldSample({ sun, animT }) {
        if (sun && (sunElevation !== sun[0] || sunAzimuth !== sun[1])) {
          [sunElevation, sunAzimuth] = sun;
          applyLighting();
        }
        if (animT !== undefined) updateAnimation(animT, animateSculpture);
      },
      onFrame(_dt, elapsed) {
        updateAnimation(elapsed, animateSculpture);
      }
    };
  }
});
