// V0b C1 卡片烘焙（方案 D，lead 2026-11-27 批准）：只用生产主视图与已有调试输出，不走 GI capture。
// 每张卡一帧：窄视场透视相机位于卡平面法向 D 处，near = D−ε（裁掉平面前方），平面后方 > +ε 的赢家在回读时按空处理。
// 像素 = ε/4（4×4 超采样）；BaseColor（诊断 6，线性未光照）与 ShadingNormal（诊断 7，世界法线×0.5+0.5）各扫一遍。
// 覆盖 = VisibilityKey 赢家 ∧ 深度在薄片内（生产 MASK coverage 程序决定）。TAA/抖动关闭，不经后处理。不改任何生产对象。
import { Renderer, Scene, PerspectiveCamera } from "../../../engine/src/index.ts";
import { loadAssetRelease } from "../../../engine/src/assets.ts";
import { exampleImageKernels } from "../../../examples/shared/image-kernels.ts";
import { decodeFloat16 } from "../../../engine/src/core/Float16.ts";
import { viewGeometryControlSnapshot } from "../../../engine/src/gpu/ViewGeometryAbi.ts";
import { GPU_VISIBILITY_KEY_EMPTY } from "../../../engine/src/gpu/GpuVisibilityKeyAbi.ts";

const MiB = 1024 ** 2;
const SIZE = 2048, SS = 4;
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const progress = { phase: "idle", errors: [], cards: 0 };
const check = (condition, message) => { if (!condition) throw new Error(message); };
window.__c1Bake = { run, report: () => progress };

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

async function gzipBase64(bytes) {
  const blob = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(",") + 1);
}

// 只读包装主视图工作状态回读环（同 v0-page traceWork），按帧号记录生产控制头。
function traceWork(renderer) {
  const streaming = renderer._modelResidency.streaming;
  const rows = new Map();
  const consume = streaming.consumeWorkStatus;
  const wrapped = new WeakSet();
  streaming.consumeWorkStatus = function (context, completedFrame) {
    const ring = context.work;
    if (ring && !wrapped.has(ring)) {
      wrapped.add(ring);
      const poll = ring.poll.bind(ring);
      ring.poll = async (frame) => {
        const statuses = await poll(frame);
        for (const status of statuses) {
          if (context.shadow) continue;
          const h = viewGeometryControlSnapshot(status.bytes);
          rows.set(status.frameIndex, { emittedTriangles: h.emittedTriangles, selectedClusters: h.selectedClusters,
            traversalPeakWave: h.traversalPeakWave, traversalDropped: h.traversalDropped,
            packetDroppedTriangles: h.packetDroppedTriangles, status: h.status });
        }
        return statuses;
      };
    }
    return consume.call(this, context, completedFrame);
  };
  return rows;
}

async function run({ protocol, releaseId, cards, sweeps, distance, sse, packetMiB, passes }) {
  check(progress.phase === "idle", "Each document accepts only one run");
  const config = protocol.render;
  const scene = new Scene();
  const camera = new PerspectiveCamera({ near: distance * 0.5, far: distance * 4, aspect: 1 });
  let renderer, source, attachment, work;
  const submit = async (deadline) => {
    const frameIndex = renderer.frame_count;
    for (;;) {
      check(progress.errors.length === 0, progress.errors.join("\n"));
      check(performance.now() < deadline, `Frame deadline in ${progress.phase}`);
      await nextFrame();
      renderer.render(scene, camera, config.stepSeconds);
      if (renderer.frame_count > frameIndex) return frameIndex;
    }
  };
  // 卡片相机：节点相机看 +Z，view x = −local x。取列 X=−U、Y=V、Z=−W（W=U×V），则屏幕右 = +U、上 = +V，
  // 相机位于 center + D·W 看向 −W；双面法线被翻向相机，即 W 侧，与卡片四边形法线 W 一致。
  // side = −1（诊断）：相机在 −W 侧看向 +W，列 X=U、Y=V、Z=W（仍右手系）；屏幕右 = −U，回读时按列镜像回卡片朝向。
  // nearMargin（诊断）：near = D − nearMargin；缺省为 ε（只裁平面前方 > ε 的几何）。
  const poseCard = (card, side = 1, nearMargin = card.eps) => {
    const { corner, axisU: U, axisV: V, texels: [tu, tv], eps } = card;
    const W = cross(U, V);
    const center = [0, 1, 2].map((k) => corner[k] + U[k] * tu * eps / 2 + V[k] * tv * eps / 2);
    const pos = [0, 1, 2].map((k) => center[k] + side * W[k] * distance);
    camera.setLocalMatrix(side > 0
      ? [-U[0], -U[1], -U[2], 0, V[0], V[1], V[2], 0, -W[0], -W[1], -W[2], 0, ...pos, 1]
      : [U[0], U[1], U[2], 0, V[0], V[1], V[2], 0, W[0], W[1], W[2], 0, ...pos, 1]);
    camera.near = distance - nearMargin;
    camera.far = distance + 1;
    camera.fovRadians = 2 * Math.atan((SIZE / 2) * (eps / SS) / distance);
    camera.update();
  };
  const settleCard = async () => {
    const start = renderer.frame_count;
    const deadline = performance.now() + 90_000;
    for (;;) {
      await submit(deadline);
      const refinement = renderer.sceneRefinementEvidence(scene);
      check(refinement?.phase !== "failed", JSON.stringify(refinement));
      if (refinement?.phase === "view-settled" && !renderer.sceneUsesBootstrapShading(scene) &&
          renderer.frame_count >= start + 4) return refinement;
    }
  };
  const capture = async (roi) => {
    const device = renderer.device;
    const surface = renderer._defaultViewState.surface;
    const prepare = surface.prepareFrameNow, encode = surface.encode;
    let frame, captures;
    surface.prepareFrameNow = function (input) { frame = input; return prepare.call(this, input); };
    surface.encode = function (encoder) {
      encode.call(this, encoder);
      check(frame?.output?.format === "rgba16float" && frame.visibility.format === "rg32uint" &&
        frame.depth.format === "depth32float" && frame.width === SIZE && frame.height === SIZE,
        "Unexpected Surface output, visibility, depth or size");
      check(!captures, "Expected one Surface pass per frame");
      captures = [];
      for (const s of [
        { texture: frame.output, px: 8, origin: { x: roi.x, y: roi.y }, w: roi.w, h: roi.h },
        { texture: frame.visibility, px: 8, origin: { x: roi.x, y: roi.y }, w: roi.w, h: roi.h },
        { texture: frame.depth, px: 4, w: SIZE, h: SIZE, aspect: "depth-only" }
      ]) {
        const row = Math.ceil(s.w * s.px / 256) * 256;
        const buffer = device.createBuffer({ size: row * s.h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        captures.push({ buffer, row });
        encoder.copyTextureToBuffer({ texture: s.texture, origin: s.origin, aspect: s.aspect }, { buffer, bytesPerRow: row }, [s.w, s.h]);
      }
    };
    try {
      const frameIndex = await submit(performance.now() + 30_000);
      check(captures, "Frame submitted without capture");
      await Promise.all(captures.map(({ buffer }) => buffer.mapAsync(GPUMapMode.READ)));
      const [color, key, depth] = captures.map(({ buffer, row }) => ({ view: new DataView(buffer.getMappedRange().slice(0)), row }));
      return { frameIndex, color, key, depth };
    } finally {
      surface.prepareFrameNow = prepare;
      surface.encode = encode;
      for (const { buffer } of captures ?? []) buffer.destroy();
    }
  };
  try {
    progress.phase = "initialize";
    const context = document.querySelector("#viewport").getContext("webgpu");
    check(devicePixelRatio === 1, `Unexpected DPR ${devicePixelRatio}`);
    renderer = new Renderer({
      imageTextureKernels: await exampleImageKernels(),
      autoExposure: false, fixedExposure: config.exposure, renderScale: 1,
      enablePhysicalEnvironment: true, enableVsm: false,
      ambientOcclusion: { enabled: false }, screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false },
      frameGeometry: { maxBytes: packetMiB * MiB, ownerMaxBytes: 2048 * MiB },
      geometryProducts: { metadataBytes: 256 * MiB, cpuMetadataBytes: 1024 * MiB,
        residency: { requestedProfile: "HighEnd", configuredCapacityBytes: 1024 * MiB,
          configuredBankBytes: 256 * MiB, configuredResidentDescriptorBytes: 128 * MiB,
          initialBankBytes: 128 * MiB, queryCpuBytes: 256 * MiB } }
    });
    await renderer.initialize({ context });
    renderer.device.addEventListener("uncapturederror", (event) => progress.errors.push(event.error.message));
    renderer.pixel_ratio = 1;
    renderer.resize(SIZE, SIZE);
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.shadowVisibilityEnabled = false;
    renderer.bloom_enabled = false;
    renderer.packed_visibility_sse_threshold = sse;
    renderer.packed_visibility_motion_sse_scale = 1;
    const environment = scene.physical_environment;
    environment.setSource("physical");
    environment.setSolarEnabled(true);
    // 光照不影响 BaseColor/ShadingNormal 诊断输出；仅需合法的归一化方向。
    const sun = [0.3, 0.8, 0.5], sunLength = Math.hypot(...sun);
    environment.setSun(sun.map((x) => x / sunLength), [1.474, 1.8504, 1.91198]);
    environment.weather.configure({ enabled: false });
    scene.volumetrics.configureHeight({ enabled: false });
    progress.phase = "load";
    source = await loadAssetRelease(new URL("/__pine-v0/release.json", location.href).href, undefined, undefined,
      { geometryMetadataBytes: 1024 * MiB, locatorCacheBytes: 16 * MiB, activePlacementCapacity: 2_097_152 });
    check(source.release.root.releaseId === releaseId, "Wrong Release loaded");
    attachment = await source.attach(scene);
    check(attachment.placements === source.product.placements && attachment.placements > 0, "Incomplete placement attachment");
    await renderer.prepare(scene);
    work = traceWork(renderer);
    progress.resolution = renderer.resolutionEvidence();
    const results = [];
    // 诊断模式（lead 2026-11-27）：逐 pass 原样落盘 ROI 内的 [reverse-Z depth f32, key.first u32, key.second u32]，统计在 CPU 侧做。
    // pass.kind "card"：{ card, side, nearMargin, sse }；"production"：{ eye, target, fovRadians, sse, roi }。
    if (passes) {
      renderer.render_debug_view = "base-color";
      for (const pass of passes) {
        progress.phase = `diag-${pass.id}`;
        renderer.packed_visibility_sse_threshold = pass.sse;
        let roi;
        if (pass.kind === "card") {
          const card = cards.find(({ id }) => id === pass.card);
          check(card, `Unknown card ${pass.card}`);
          poseCard(card, pass.side, pass.nearMargin);
          const [tu, tv] = card.texels;
          roi = { x: SIZE / 2 - (SS * tu) / 2, y: SIZE / 2 - (SS * tv) / 2, w: SS * tu, h: SS * tv };
        } else {
          // 生产视角对照：协议机位看向卡片中心，像素尺寸与协议 1080p/44° 相同；ROI = 卡片四角投影外包 + 8 px。
          const card = cards.find(({ id }) => id === pass.card);
          check(card, `Unknown card ${pass.card}`);
          const { corner, axisU: U, axisV: V, texels: [tu, tv], eps } = card;
          const at = (a, b) => [0, 1, 2].map((k) => corner[k] + U[k] * a + V[k] * b);
          const center = at(tu * eps / 2, tv * eps / 2);
          camera.setLocalMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
          camera.position.set(...pass.eye);
          camera.lookAt({ x: center[0], y: center[1], z: center[2] });
          camera.near = pass.near;
          camera.far = pass.far;
          camera.fovRadians = 2 * Math.atan((SIZE / pass.protocolHeight) * Math.tan(pass.protocolFovRadians / 2));
          camera.update();
          const m = camera.viewProjectionMatrix;
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const p of [at(0, 0), at(tu * eps, 0), at(0, tv * eps), at(tu * eps, tv * eps)]) {
            const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
            const x = ((m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w + 1) / 2 * SIZE;
            const y = (1 - (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w) / 2 * SIZE;
            x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
          }
          const clamp = (v) => Math.max(0, Math.min(SIZE, v));
          const rx = clamp(Math.floor(x0) - 8), ry = clamp(Math.floor(y0) - 8);
          roi = { x: rx, y: ry, w: clamp(Math.ceil(x1) + 8) - rx, h: clamp(Math.ceil(y1) + 8) - ry };
          check(roi.w > 0 && roi.h > 0, "Production ROI is empty");
        }
        const refinement = await settleCard();
        const shot = await capture(roi);
        const deadline = performance.now() + 15_000;
        while (!work.has(shot.frameIndex)) await submit(deadline);
        const header = work.get(shot.frameIndex);
        const raw = new Uint32Array(roi.w * roi.h * 3);
        const f32 = new Float32Array(raw.buffer);
        for (let y = 0; y < roi.h; y++) {
          for (let x = 0; x < roi.w; x++) {
            const o = (y * roi.w + x) * 3, k = y * shot.key.row + x * 8;
            f32[o] = shot.depth.view.getFloat32((roi.y + y) * shot.depth.row + (roi.x + x) * 4, true);
            raw[o + 1] = shot.key.view.getUint32(k, true);
            raw[o + 2] = shot.key.view.getUint32(k + 4, true);
          }
        }
        const meta = { ...pass, roi, frameIndex: shot.frameIndex, near: camera.near, far: camera.far,
          fovRadians: camera.fovRadians, view: [...camera.viewMatrix], projection: [...camera.projectionMatrix],
          emptyKey: GPU_VISIBILITY_KEY_EMPTY, work: header, refinementPhase: refinement?.phase,
          truncated: header.traversalDropped !== 0 || header.packetDroppedTriangles !== 0 || header.status !== 0 };
        await window.__c1Save("diag", pass.id, await gzipBase64(raw), meta);
        results.push(meta);
        progress.cards = results.length;
      }
      check(progress.errors.length === 0, progress.errors.join("\n"));
      return { status: "diagnosed", releaseId, distance, supersample: SS, canvas: SIZE, frames: renderer.frame_count, cards: results };
    }
    for (const sweep of sweeps) {
      progress.phase = `sweep-${sweep}`;
      renderer.render_debug_view = sweep;
      for (const card of cards) {
        poseCard(card);
        const refinement = await settleCard();
        const [tu, tv] = card.texels;
        const roi = { x: SIZE / 2 - (SS * tu) / 2, y: SIZE / 2 - (SS * tv) / 2, w: SS * tu, h: SS * tv };
        check(Number.isInteger(roi.x) && Number.isInteger(roi.y) && roi.x >= 0 && roi.y >= 0, "ROI exceeds the canvas");
        const shot = await capture(roi);
        const deadline = performance.now() + 15_000;
        while (!work.has(shot.frameIndex)) await submit(deadline);
        const header = work.get(shot.frameIndex);
        // 4×4 下采样：存 [覆盖子样本数 0..16, c0, c1, c2]（u16）；c 为线性 BaseColor 或世界法线×0.5+0.5。
        const out = new Uint16Array(tu * tv * 4);
        const threshold = camera.near / (distance + card.eps);
        let covered = 0, behind = 0, nonfinite = 0, sum = [0, 0, 0];
        for (let j = 0; j < tv; j++) {
          for (let i = 0; i < tu; i++) {
            let n = 0, a = 0, b = 0, c = 0;
            for (let sy = 0; sy < SS; sy++) {
              for (let sx = 0; sx < SS; sx++) {
                const x = SS * i + sx, y = SS * j + sy;
                const k = y * shot.key.row + x * 8;
                const first = shot.key.view.getUint32(k, true), second = shot.key.view.getUint32(k + 4, true);
                if (first === GPU_VISIBILITY_KEY_EMPTY && second === GPU_VISIBILITY_KEY_EMPTY) continue;
                const d = shot.depth.view.getFloat32((roi.y + y) * shot.depth.row + (roi.x + x) * 4, true);
                if (!(d >= threshold)) { behind++; continue; }
                const at = y * shot.color.row + x * 8;
                const r = decodeFloat16(shot.color.view.getUint16(at, true));
                const g = decodeFloat16(shot.color.view.getUint16(at + 2, true));
                const bl = decodeFloat16(shot.color.view.getUint16(at + 4, true));
                if (![r, g, bl].every(Number.isFinite)) { nonfinite++; continue; }
                if (sweep === "shading-normal") { a += r * 2 - 1; b += g * 2 - 1; c += bl * 2 - 1; }
                else { a += r; b += g; c += bl; }
                n++;
              }
            }
            const o = (j * tu + i) * 4;
            out[o] = n;
            if (n) {
              let v = [a / n, b / n, c / n];
              if (sweep === "shading-normal") {
                const len = Math.hypot(...v) || 1;
                v = v.map((x) => x / len);
                sum = sum.map((s, q) => s + v[q] * n);
                v = v.map((x) => x * 0.5 + 0.5);
              } else sum = sum.map((s, q) => s + v[q] * n);
              for (let q = 0; q < 3; q++) out[o + 1 + q] = Math.round(Math.min(1, Math.max(0, v[q])) * 65535);
              covered += n;
            }
          }
        }
        const meta = { id: card.id, sweep, frameIndex: shot.frameIndex, roi, fovRadians: camera.fovRadians,
          near: camera.near, distance, eps: card.eps, coveredSubsamples: covered, behindSlabSubsamples: behind, nonfinite,
          subsamples: tu * tv * SS * SS, meanValue: covered ? sum.map((s) => s / covered) : null, work: header,
          refinementPhase: refinement?.phase,
          truncated: header.traversalDropped !== 0 || header.packetDroppedTriangles !== 0 || header.status !== 0 };
        await window.__c1Save(sweep, card.id, await gzipBase64(out), meta);
        results.push(meta);
        progress.cards = results.length;
      }
    }
    check(progress.errors.length === 0, progress.errors.join("\n"));
    return { status: "baked", releaseId, sse, packetMiB, distance, supersample: SS, canvas: SIZE,
      resolution: progress.resolution, frames: renderer.frame_count, cards: results };
  } finally {
    attachment?.detach();
    try {
      if (attachment) await renderer.releaseScene(scene);
    } finally {
      try { await source?.close(); } finally { renderer?.destroy(); }
    }
  }
}
