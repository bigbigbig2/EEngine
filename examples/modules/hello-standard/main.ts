import { runExampleApp } from "../../shared/example-app.ts";
import { createHelloStandardScene, HELLO_STANDARD_VIEWS } from "./scene.ts";

/**
 * EEngine Golden Quickstart · Standard Pipeline (`preset: "standard"`).
 * Zero asset downloads, zero post-init overrides: pure engine defaults out of the box
 * (0.67× Native TSR v2 + VSM + 32-bit VBAO + Multi-Bounce GI + Hybrid Reflections + Physical Sky).
 */
runExampleApp({
  id: "hello-standard",
  title: "Hello Standard · 标准管线范例",
  mode: "procedural",
  renderer: { preset: "standard" },
  camera: {
    near: 0.05,
    far: 300,
    fovDegrees: 48,
    position: HELLO_STANDARD_VIEWS.courtyard!.position,
    target: HELLO_STANDARD_VIEWS.courtyard!.target
  },
  controls: {
    kind: "orbit",
    enableDamping: true,
    dampingFactor: 0.08,
    minDistance: 2.0,
    maxDistance: 28
  },
  views: HELLO_STANDARD_VIEWS,
  defaultView: "courtyard",
  panel: {
    subtitle: "Standard Pipeline · 0.67× Native TSR v2",
    defaultDirectory: "场景",
    postProcess: true
  },
  setup({ panel }) {
    const { scene, kineticRing, setSunAngles } = createHelloStandardScene();
    let animateRing = true;
    let sunElevation = 32;
    let sunAzimuth = 38;

    if (panel) {
      const folder = panel.group("场景", "阳光庭院控制", true);
      panel.bind(folder, {
        label: "太阳高度角 (°)",
        read: () => sunElevation,
        write: (v) => {
          sunElevation = v;
          setSunAngles(sunElevation, sunAzimuth);
        },
        options: { min: 6, max: 78, step: 1 }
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
        label: "动态黄铜环旋转（检验 TSR）",
        read: () => animateRing,
        write: (v) => {
          animateRing = v;
        }
      });
    }

    return {
      scene,
      framing: () => ({ center: [0, 1.5, -0.5], radius: 8.0 }),
      onFrame(_dt, elapsed) {
        if (!animateRing) return;
        const yaw = elapsed * 0.45;
        const pitch = Math.sin(elapsed * 0.7) * 0.35;
        const cy = Math.cos(yaw), sy = Math.sin(yaw);
        const cp = Math.cos(pitch), sp = Math.sin(pitch);
        kineticRing.quaternion.set(sp * cy, cp * sy, -sp * sy, cp * cy);
      }
    };
  }
});
