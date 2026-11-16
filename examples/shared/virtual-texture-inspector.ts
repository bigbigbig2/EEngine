import type { Renderer } from "../../engine/src/index.ts";
import type { ExampleControls } from "./example-controls.ts";

const PAGE_SIZE = 384;
const COLORS = {
  empty: "#e6ebed",
  resident: "#78bda3",
  wanted: "#df877d",
  pending: "#dfb96e",
  used: "#70b7ce",
  pinned: "#a49bd0"
};

export function createVirtualTextureInspector(renderer: Renderer, ui: ExampleControls) {
  const root = document.createElement("aside");
  root.className = "vt-inspector";
  root.setAttribute("aria-label", "虚拟纹理观察窗口");
  root.innerHTML = `<div class="vt-inspector-toolbar"><strong>VT 观察</strong><select aria-label="观察纹理"></select><button type="button" class="vt-dismiss" aria-label="隐藏观察窗口">×</button></div>
    <div class="vt-inspector-cards">
      <section><header><span>虚拟分页</span><label>Mip <input aria-label="虚拟页 Mip" type="number" min="0" value="0"></label></header><canvas width="384" height="384" aria-label="虚拟页驻留地图"></canvas><output class="vt-page-caption">等待反馈</output></section>
      <section><header><span>物理缓存</span><label>层 <input aria-label="物理缓存层" type="number" min="0" value="0"></label></header><canvas width="384" height="384" aria-label="真实物理纹理缓存"></canvas><output class="vt-atlas-caption">等待 GPU 预览</output></section>
    </div>
    <div class="vt-page-legend">${[
      [COLORS.resident, "驻留"],
      [COLORS.wanted, "缺页"],
      [COLORS.pending, "加载"],
      [COLORS.used, "使用"],
      [COLORS.pinned, "尾页"]
    ]
      .map(([color, label]) => `<span style="--key:${color}">${label}</span>`)
      .join("")}</div>
    <div class="vt-streaming-stats"><div><span>驻留页</span><strong data-stat="resident">—</strong></div><div><span>待加载</span><strong data-stat="pending">—</strong></div><div><span>上传 MiB/s</span><strong data-stat="upload">—</strong></div><div><span>缓存 MiB</span><strong data-stat="memory">—</strong></div></div>
    <div class="vt-inspector-footer"><span class="vt-state">等待反馈</span><span class="vt-evictions">全局 VT · 2 Hz</span></div>
    <nav class="vt-camera" aria-label="地形镜头"><button type="button" data-action="frame-scene" aria-label="地形视角">地形</button><button type="button" data-action="overview" aria-label="总览">总览</button><button type="button" data-action="close-view" aria-label="贴近地面">近景</button></nav>
    <output class="vt-error" hidden></output>`;
  document.body.append(root);
  const select = root.querySelector("select")!;
  const mip = root.querySelector<HTMLInputElement>('[aria-label="虚拟页 Mip"]')!;
  const layer = root.querySelector<HTMLInputElement>('[aria-label="物理缓存层"]')!;
  const [pageCanvas, atlasCanvas] = [...root.querySelectorAll("canvas")];
  const pageContext = pageCanvas!.getContext("2d")!;
  const atlasContext = atlasCanvas!.getContext("2d")!;
  const pageCaption = root.querySelector<HTMLOutputElement>(".vt-page-caption")!;
  const atlasCaption = root.querySelector<HTMLOutputElement>(".vt-atlas-caption")!;
  const stats = root.querySelector<HTMLOutputElement>(".vt-streaming-stats")!;
  const status = root.querySelector<HTMLElement>(".vt-state")!;
  const evictions = root.querySelector<HTMLElement>(".vt-evictions")!;
  const errorOutput = root.querySelector<HTMLOutputElement>(".vt-error")!;
  const note = document.createElement("output");
  note.className = "vt-view-legend";
  ui.panel.content(ui.section("虚拟纹理"), note);
  let optionsKey = "";
  let lastAtlas = "";
  let previousTime = performance.now();
  let previousBytes = -1;
  let disposed = false;
  const life = new AbortController();
  root.querySelector(".vt-dismiss")!.addEventListener(
    "click",
    () => {
      ui.set("vt-previews", false);
      refresh();
    },
    { signal: life.signal }
  );
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-action]")) {
    button.addEventListener(
      "click",
      () => {
        ui.run(button.dataset.action!);
      },
      { signal: life.signal }
    );
  }
  const owner = () => renderer.graphics.texture_residency_if_created?.virtualTextures;
  const selection = () => {
    const residency = owner();
    if (!residency) return;
    const selected = Number(select.value || 0xffffffff);
    residency.setDebugSelection(selected, ui.flag("vt-borders") || viewMode() === "vt-pages");
  };
  select.addEventListener(
    "change",
    () => {
      layer.value = "0";
      lastAtlas = "";
      selection();
      refresh();
    },
    { signal: life.signal }
  );
  mip.addEventListener("change", () => refresh(), { signal: life.signal });
  layer.addEventListener(
    "change",
    () => {
      lastAtlas = "";
      refresh();
    },
    { signal: life.signal }
  );
  const viewMode = () => renderer.render_debug_view;
  const updateLegend = () => {
    const mode = viewMode();
    const content =
      mode === "vt-wanted-mip" || mode === "vt-actual-mip"
        ? '<div class="vt-mip-ramp"></div><div class="vt-mip-labels"><span>0 · 精细</span><span>8</span><span>16 · 粗略</span></div>'
        : mode === "vt-fallback" || mode === "vt-fallback-overlay"
          ? '<span class="vt-legend-chip" style="--key:#839b91">满足需求</span><span class="vt-legend-chip" style="--key:#d9aa37">回退 1 级</span><span class="vt-legend-chip" style="--key:#d85d48">2 级以上</span>'
          : `<span class="vt-mode-note">${mode === "vt-pages" ? "显示所选纹理的虚拟页边界" : mode === "base-color" ? "基础颜色 · 不含光照" : mode === "shading-normal" ? "实际着色法线 · 世界空间" : mode === "roughness" ? "黑色光滑，白色粗糙" : "正常材质 · 可独立开启分页边线"}</span>`;
    if (note.dataset.mode !== mode) {
      note.innerHTML = content;
      note.dataset.mode = mode;
    }
    selection();
  };
  function refresh(): void {
    if (disposed) return;
    const residency = owner();
    const visible = ui.flag("vt-previews") && !document.hidden && !ui.panel.disposed;
    root.hidden = !visible;
    residency?.setDebugInspection(visible);
    updateLegend();
    if (!residency || !visible) return;
    const snapshot = residency.debugSnapshot(Number(select.value || 0xffffffff), Number(mip.value));
    const key = snapshot.sources.map((source) => source.base).join("/");
    if (key !== optionsKey) {
      const previous = select.value;
      select.replaceChildren(
        ...snapshot.sources.map((source) => {
          const option = document.createElement("option");
          option.value = String(source.base);
          option.textContent = `${source.semantic.startsWith("color-") ? "基础颜色" : source.semantic === "normal-xy" ? "法线" : "粗糙度 / ORM"} · ${source.width / 1024}K`;
          return option;
        })
      );
      if ([...select.options].some((option) => option.value === previous)) select.value = previous;
      optionsKey = key;
      selection();
    }
    if (!snapshot.selected) return;
    mip.max = String(snapshot.selected.mipCount - 1);
    mip.value = String(snapshot.mip);
    layer.max = String(snapshot.selected.layers - 1);
    const layerIndex = Math.min(
      Math.max(0, Math.floor(Number(layer.value) || 0)),
      snapshot.selected.layers - 1
    );
    layer.value = String(layerIndex);
    const cellWidth = PAGE_SIZE / snapshot.columns,
      cellHeight = PAGE_SIZE / snapshot.rows;
    pageContext.fillStyle = COLORS.empty;
    pageContext.fillRect(0, 0, PAGE_SIZE, PAGE_SIZE);
    for (const page of snapshot.pages) {
      pageContext.fillStyle = page.pinned
        ? COLORS.pinned
        : page.resident
          ? page.used
            ? COLORS.used
            : COLORS.resident
          : page.pending
            ? COLORS.pending
            : page.wanted
              ? COLORS.wanted
              : COLORS.empty;
      pageContext.fillRect(
        page.x * cellWidth,
        page.y * cellHeight,
        Math.max(1, cellWidth - 1),
        Math.max(1, cellHeight - 1)
      );
    }
    pageCaption.textContent = `${snapshot.columns} × ${snapshot.rows} · 反馈 F${snapshot.frame}${snapshot.mip >= snapshot.selected.tailFirst ? " · 尾页" : ""}`;
    pageCaption.title = `反馈延迟 ${Math.max(0, renderer.frame_count - snapshot.frame)} 帧`;
    pageCaption.dataset.mip = String(snapshot.mip);
    const atlas = residency.debugAtlas;
    const image = atlas.image;
    const imageKey = image ? `${image.frame}/${image.source}/${image.layer}` : "";
    if (
      image &&
      image.source === snapshot.selected.base &&
      image.layer === layerIndex &&
      imageKey !== lastAtlas
    ) {
      atlasContext.putImageData(new ImageData(image.rgba, PAGE_SIZE, PAGE_SIZE), 0, 0);
      atlasContext.strokeStyle = "#ffffff50";
      for (let tile = 1; tile < 16; tile++) {
        atlasContext.beginPath();
        atlasContext.moveTo(tile * 24, 0);
        atlasContext.lineTo(tile * 24, PAGE_SIZE);
        atlasContext.moveTo(0, tile * 24);
        atlasContext.lineTo(PAGE_SIZE, tile * 24);
        atlasContext.stroke();
      }
      lastAtlas = imageKey;
      atlasCaption.textContent = `${image.format.startsWith("bc7") ? "BC7" : image.format.startsWith("bc5") ? "BC5" : image.format.startsWith("bc4") ? "BC4" : "R8"} · 捕获 F${image.frame}`;
      atlasCaption.title = `${image.format} · 数组层 ${image.layer}`;
      atlasCaption.dataset.source = String(image.source);
    } else if (!image || image.source !== snapshot.selected.base || image.layer !== layerIndex) {
      atlasContext.fillStyle = COLORS.empty;
      atlasContext.fillRect(0, 0, PAGE_SIZE, PAGE_SIZE);
      atlasCaption.textContent = "等待 GPU 预览";
      delete atlasCaption.dataset.source;
    }
    if (atlas.error) atlasCaption.textContent = "预览出错";
    residency.requestDebugAtlas(snapshot.selected.base, layerIndex);
    const evidence = residency.evidence();
    const now = performance.now();
    const rate =
      previousBytes < 0
        ? 0
        : Math.max(0, evidence.uploadBytes - previousBytes) / Math.max((now - previousTime) / 1000, 0.001);
    previousBytes = evidence.uploadBytes;
    previousTime = now;
    const capacity = snapshot.pools.reduce((sum, pool) => sum + pool.capacity, 0);
    const allocated = snapshot.pools.reduce((sum, pool) => sum + pool.bytes, 0);
    stats.querySelector('[data-stat="resident"]')!.textContent = evidence.resident.toLocaleString();
    stats
      .querySelector('[data-stat="resident"]')!
      .setAttribute("title", `容量 ${capacity.toLocaleString()} 页`);
    stats.querySelector('[data-stat="pending"]')!.textContent = String(evidence.pending);
    stats.querySelector('[data-stat="upload"]')!.textContent = (rate / 1048576).toFixed(2);
    stats.querySelector('[data-stat="memory"]')!.textContent =
      `${(evidence.residentBytes / 1048576).toFixed(1)} / ${(allocated / 1048576).toFixed(0)}`;
    root.dataset.state =
      evidence.error || atlas.error
        ? "error"
        : evidence.limited
          ? "limited"
          : evidence.complete
            ? "ready"
            : "streaming";
    status.textContent =
      evidence.error || atlas.error
        ? "发生错误"
        : evidence.limited
          ? "容量受限"
          : evidence.complete
            ? "已收敛"
            : "流送中";
    status.title = `需求 ${evidence.demand.wanted} · 缺页 ${evidence.demand.missing} · 反馈缺口 ${evidence.feedback.gaps} · 溢出 ${evidence.feedback.overflows}`;
    evictions.textContent = `全局 VT · 淘汰 ${evidence.evictions}`;
    errorOutput.hidden = !evidence.error && !atlas.error;
    errorOutput.textContent = evidence.error ?? atlas.error ?? "";
  }
  ui.onChange("vt-borders", updateLegend);
  ui.onChange("vt-previews", refresh);
  ui.onChange("vt-view", updateLegend);
  document.addEventListener("visibilitychange", refresh, { signal: life.signal });
  const timer = window.setInterval(refresh, 500);
  refresh();
  return {
    refresh,
    dispose() {
      disposed = true;
      clearInterval(timer);
      life.abort();
      owner()?.setDebugInspection(false);
      root.remove();
      note.remove();
    }
  };
}
