import type { Renderer, RendererInitializeOptions, Scene } from "../../engine/src/index.ts";
import { LOADING_STAGES, LoadingState, type LoadingMode, type LoadingStage } from "./loading-state.ts";
import "./loading-screen.css";

const THEME_STORAGE_KEY = "eengine-panel-theme";

const STAGE_LANE_LABELS: Record<LoadingStage, string> = {
  environment: "运行环境",
  assets: "场景资源",
  geometry: "几何构建",
  materials: "材质纹理",
  pipelines: "着色器管线",
  frame: "首帧合成",
  refinement: "后台细化"
};

function readInitialTheme(): "smoked" | "alabaster" {
  const fromDoc = document.documentElement.dataset.eenginePanelTheme;
  if (fromDoc === "smoked" || fromDoc === "alabaster") return fromDoc;
  try {
    const saved = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
    if (saved === "smoked" || saved === "alabaster") return saved;
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return "smoked";
}

type StageRowDom = {
  root: HTMLElement;
  bar: HTMLElement;
  meta: HTMLElement;
};

const sessions = new WeakMap<Renderer, ExampleLoadingScreen>();
export function loadingFor(renderer: Renderer): ExampleLoadingScreen | undefined {
  return sessions.get(renderer);
}

/** Browser-owned presentation. Does not change Renderer configuration or submit
 * GPU work. Runs a lightweight rAF clock + 60ms evidence sampler strictly during
 * the startup curtain, cancelling immediately on reveal; 1s passive observer afterwards. */
export class ExampleLoadingScreen {
  state: LoadingState;
  private readonly root: HTMLElement;
  private readonly title: HTMLElement;
  private readonly indexEl: HTMLElement;
  private readonly percentEl: HTMLElement;
  private readonly trackEl: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly count: HTMLElement;
  private readonly clock: HTMLElement;
  private readonly stages: StageRowDom[];
  private readonly life = new AbortController();
  private started = performance.now();
  private renderer: Renderer | undefined;
  private initialized = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private rafId = 0;
  private lastSampleMs = 0;
  private stopped = false;
  private entered = false;
  private revealTimer: ReturnType<typeof setTimeout> | undefined;
  private revealing = false;
  private generation = 0;
  private readonly selection: HTMLButtonElement;

  constructor(
    private readonly options: {
      name: string;
      mode: LoadingMode;
      scene: () => Scene | undefined;
      chooseFile?: () => void;
    }
  ) {
    this.state = new LoadingState(options.mode);
    const theme = readInitialTheme();
    document.documentElement.dataset.eenginePanelTheme = theme;
    this.root = document.createElement("section");
    this.root.className = "engine-loading-screen";
    this.root.dataset.mode = "startup";
    this.root.dataset.theme = theme;
    this.root.setAttribute("aria-label", "EEngine 加载状态");
    this.root.innerHTML = `<main class="els-center">
      <div class="els-heading">
        <div class="els-heading-main">
          <span class="els-index"></span>
          <strong class="els-title"></strong>
        </div>
        <span class="els-percent"></span>
      </div>
      <div class="els-track" role="progressbar" aria-label="当前任务正在进行"><span class="els-fill"></span></div>
      <div class="els-info">
        <div class="els-status-col">
          <p class="els-detail" role="status" aria-live="polite"></p>
          <p class="els-count"></p>
        </div>
        <span class="els-clock"></span>
      </div>
      <div class="els-stages" aria-label="启动阶段与并行进度"></div>
      <div class="els-actions">
        <button class="els-choose" type="button" hidden>选择 GLB 模型</button>
        <button class="els-retry" type="button" hidden>重新加载示例</button>
        <button class="els-enter" type="button" hidden>进入当前画面</button>
      </div>
    </main>`;

    this.title = this.root.querySelector(".els-title")!;
    this.indexEl = this.root.querySelector(".els-index")!;
    this.percentEl = this.root.querySelector(".els-percent")!;
    this.trackEl = this.root.querySelector(".els-track")!;
    this.detail = this.root.querySelector(".els-detail")!;
    this.count = this.root.querySelector(".els-count")!;
    this.clock = this.root.querySelector(".els-clock")!;
    this.selection = this.root.querySelector<HTMLButtonElement>(".els-choose")!;
    this.selection.hidden = !options.chooseFile;

    this.root.querySelector(".els-enter")!.addEventListener(
      "click",
      () => {
        this.entered = true;
        this.paint();
        this.schedule();
      },
      { signal: this.life.signal }
    );
    this.selection.addEventListener("click", () => options.chooseFile?.(), { signal: this.life.signal });
    this.root
      .querySelector(".els-retry")!
      .addEventListener("click", () => location.reload(), { signal: this.life.signal });

    const stagesHost = this.root.querySelector(".els-stages")!;
    this.stages = LOADING_STAGES.map(([id, fullName], idx) => {
      const item = document.createElement("div");
      item.className = "els-stage";
      const num = document.createElement("span");
      num.className = "els-stage-num";
      num.textContent = String(idx + 1).padStart(2, "0");
      const label = document.createElement("span");
      label.className = "els-stage-label";
      label.textContent = STAGE_LANE_LABELS[id];
      const rail = document.createElement("div");
      rail.className = "els-stage-rail";
      const bar = document.createElement("span");
      bar.className = "els-stage-bar";
      rail.append(bar);
      const meta = document.createElement("span");
      meta.className = "els-stage-meta";
      item.append(num, label, rail, meta);
      item.title = `${fullName} · 等待真实任务`;
      stagesHost.append(item);
      return { root: item, bar, meta };
    });

    window.addEventListener(
      "eengine-panel-theme-change",
      (event) => {
        const next = (event as CustomEvent<{ theme?: string }>).detail?.theme;
        if (next === "smoked" || next === "alabaster") {
          this.root.dataset.theme = next;
        }
      },
      { signal: this.life.signal }
    );

    // Loading owns interaction until a real completed frame without drawing a viewport focus border.
    this.root.tabIndex = -1;
    this.root.addEventListener(
      "keydown",
      (event) => {
        event.stopPropagation();
        if (event.key === "Tab" && this.root.dataset.mode !== "refinement") {
          const buttons = [...this.root.querySelectorAll<HTMLButtonElement>("button:not([hidden])")];
          if (!buttons.length) event.preventDefault();
          else if (
            event.shiftKey &&
            (document.activeElement === buttons[0] || document.activeElement === this.root)
          ) {
            event.preventDefault();
            buttons.at(-1)!.focus();
          } else if (!event.shiftKey && document.activeElement === buttons.at(-1)) {
            event.preventDefault();
            buttons[0]!.focus();
          }
        }
      },
      { signal: this.life.signal }
    );

    const splash = document.getElementById("engine-boot-splash");
    if (splash) splash.replaceWith(this.root);
    else document.body.append(this.root);
    document.documentElement.classList.add("engine-loading-owned");
    this.root.focus({ preventScroll: true });
    document.addEventListener("visibilitychange", () => this.schedule(), { signal: this.life.signal });
    window.addEventListener("pagehide", () => this.dispose(), { once: true, signal: this.life.signal });
    this.paint();
    this.schedule();
  }

  async task<T>(stage: LoadingStage, detail: string, run: () => T | Promise<T>): Promise<T> {
    const generation = this.generation;
    const token = this.state.begin(stage, detail);
    this.selection.hidden = true;
    this.paint();
    this.schedule();
    try {
      const value = await run();
      if (generation === this.generation) {
        this.state.finish(token);
        this.paint();
      }
      return value;
    } catch (error) {
      if (generation === this.generation) this.fail(error);
      throw error;
    } finally {
      this.schedule();
    }
  }

  async initialize(renderer: Renderer, options: RendererInitializeOptions): Promise<void> {
    this.bind(renderer);
    await this.task("environment", "协商 WebGPU 能力并初始化运行时", () => renderer.initialize(options));
    if (!this.stopped && this.renderer === renderer) {
      this.initialized = true;
      this.tick();
    }
  }

  prepare(renderer: Renderer, scene: Scene): Promise<void> {
    return this.task("geometry", "准备场景几何、材质与实际渲染管线", () => renderer.prepare(scene));
  }

  bind(renderer: Renderer): void {
    if (this.stopped || this.renderer === renderer) return;
    if (this.renderer) sessions.delete(this.renderer);
    this.initialized = false;
    this.renderer = renderer;
    sessions.set(renderer, this);
    this.schedule();
  }

  recovered(renderer: Renderer): void {
    if (this.stopped) return;
    this.generation++;
    this.state = new LoadingState(this.options.mode);
    this.started = performance.now();
    this.entered = false;
    if (this.revealTimer !== undefined) clearTimeout(this.revealTimer);
    this.revealing = false;
    this.bind(renderer);
    this.initialized = true;
    this.schedule();
  }

  fail(error: unknown): void {
    if (this.stopped) return;
    this.state.fail(error);
    this.paint();
    this.schedule();
  }

  cancel(): void {
    if (!this.state.error) this.dispose();
  }

  private stopLoops(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
  }

  private schedule(): void {
    this.stopLoops();
    if (this.stopped || this.state.error || document.hidden || this.state.waitingForInput) return;

    // During startup curtain: smooth 60fps clock + 60ms real engine evidence sampling.
    if (!this.state.complete && !this.entered) {
      this.lastSampleMs = performance.now();
      const step = (now: number) => {
        this.rafId = 0;
        if (
          this.stopped ||
          this.state.error ||
          document.hidden ||
          this.state.waitingForInput ||
          this.state.complete ||
          this.entered
        ) {
          this.schedule();
          return;
        }
        this.clock.textContent = `${((now - this.started) / 1000).toFixed(2)}s`;
        if (now - this.lastSampleMs >= 60) {
          this.lastSampleMs = now;
          try {
            this.tick();
          } catch (error) {
            this.fail(error);
            return;
          }
        }
        if (!this.state.complete && !this.entered && !this.state.error && !this.stopped) {
          this.rafId = requestAnimationFrame(step);
        } else {
          this.schedule();
        }
      };
      this.rafId = requestAnimationFrame(step);
      return;
    }

    // After first frame reveal: zero rAF; passive 1s observer only.
    this.timer = setTimeout(() => {
      try {
        this.tick();
      } catch (error) {
        this.fail(error);
      }
      this.schedule();
    }, 1000);
  }

  private tick(): void {
    const renderer = this.renderer;
    if (renderer?.device && this.initialized) {
      if (renderer.deviceLost) {
        this.fail(new Error("WebGPU 设备丢失，请重新加载示例"));
        return;
      }
      const scene = this.options.scene();
      const refinement = scene ? renderer.sceneRefinementEvidence(scene) : null;
      const startup = this.state.complete || this.entered ? null : renderer.initializationEvidence(scene);
      this.state.observe({
        firstCompleted:
          this.state.revealed ||
          refinement?.firstCompletedAtMs != null ||
          startup?.firstCompletedAtMs != null,
        fullMaterialCompleted:
          this.state.complete || this.entered
            ? Boolean(scene && !renderer.sceneUsesBootstrapShading(scene))
            : startup?.firstFullMaterialCompletedAtMs != null,
        bootstrap: scene ? renderer.sceneUsesBootstrapShading(scene) : false,
        pipelines: startup?.pipelines,
        textures: this.state.complete || this.entered ? undefined : renderer.texturePreparationEvidence(),
        startup: startup
          ? {
              initializeReadyAtMs: startup.initializeReadyAtMs,
              publicationBuildMs: startup.publicationBuildMs,
              textureProductsMs: startup.textureProductsMs,
              nativeMaterialsMs: startup.nativeMaterialsMs,
              firstPrepareReadyAtMs: startup.firstPrepareReadyAtMs,
              firstSubmittedAtMs: startup.firstSubmittedAtMs
            }
          : null,
        refinement
      });
    }
    this.paint();
  }

  private paint(): void {
    if (this.stopped) return;
    const { state } = this;
    const index = LOADING_STAGES.findIndex(([id]) => id === state.current);
    const activeLanes = state.activeStages.filter((id) => id !== "refinement");
    const text = state.error
      ? "加载失败"
      : state.waitingForInput
        ? "等待选择模型"
        : LOADING_STAGES[index]![1];
    this.title.textContent = text;
    const parallelTag =
      !state.error && !state.complete && activeLanes.length >= 2
        ? ` · ${activeLanes.length} 项并行`
        : "";
    this.indexEl.textContent = `${String(index + 1).padStart(2, "0")} / 07${parallelTag}`;
    if (this.detail.textContent !== state.detail) this.detail.textContent = state.detail;
    this.count.textContent = state.complete
      ? "首帧已就绪 · 后续细化继续在后台进行"
      : state.count || `已完成 ${state.completedStages} / ${state.requiredStages} 项阶段`;

    const pct = state.progress;
    this.percentEl.textContent = `${pct}%`;
    this.root.style.setProperty("--els-progress", `${pct}%`);
    this.clock.textContent = state.waitingForInput
      ? "等待输入"
      : `${((performance.now() - this.started) / 1000).toFixed(2)}s`;

    const isWorking = !state.complete && !state.error && !state.waitingForInput;
    this.trackEl.classList.toggle("is-working", isWorking);

    if ((state.complete || this.entered) && !this.revealing && this.root.dataset.mode === "startup") {
      this.revealing = true;
      this.root.classList.add("els-leaving");
      this.revealTimer = setTimeout(() => {
        if (!this.stopped && !this.state.error) {
          this.root.dataset.mode = "refinement";
          this.root.classList.remove("els-leaving");
          if (this.state.complete) this.root.hidden = true;
          if (this.root.contains(document.activeElement))
            document.querySelector<HTMLCanvasElement>("#viewport")?.focus({ preventScroll: true });
        }
      }, 240);
    }
    if (state.error) {
      const firstFailure = this.root.dataset.mode !== "failed";
      this.root.classList.remove("els-leaving");
      this.root.dataset.mode = "failed";
      if (firstFailure) this.root.focus({ preventScroll: true });
    } else if (!state.revealed) {
      this.root.dataset.mode = "startup";
    }

    this.root.dataset.stage = state.current;
    this.root.dataset.waiting = String(state.waitingForInput);
    this.root.querySelector<HTMLButtonElement>(".els-retry")!.hidden = !state.error;
    this.root.querySelector<HTMLButtonElement>(".els-enter")!.hidden =
      state.observation?.refinement?.phase !== "limited";

    this.trackEl.setAttribute("aria-label", "实际启动任务完成进度");
    this.trackEl.setAttribute("aria-valuemin", "0");
    this.trackEl.setAttribute("aria-valuemax", "100");
    this.trackEl.setAttribute("aria-valuenow", String(pct));
    this.trackEl.setAttribute(
      "aria-valuetext",
      state.complete
        ? "首帧启动完成，100%；后续细化继续在后台进行"
        : `启动任务 ${state.completedStages} / ${state.requiredStages} 项完成，${pct}%`
    );

    this.stages.forEach((row, idx) => {
      const [id, fullName] = LOADING_STAGES[idx]!;
      const status = state.stages.get(id)!;
      const frac = state.stageFraction(id);
      row.root.dataset.state = status;
      row.root.dataset.indeterminate = status === "active" && frac === null ? "true" : "false";
      if (status === "done") {
        row.bar.style.width = "100%";
      } else if (status === "active" && frac !== null) {
        row.bar.style.width = `${Math.max(4, Math.round(frac * 100))}%`;
      } else if (status === "active") {
        row.bar.style.width = "";
      } else {
        row.bar.style.width = "0%";
      }
      const metaText = state.stageMeta(id);
      if (row.meta.textContent !== metaText) row.meta.textContent = metaText;
      row.root.title =
        status === "skipped"
          ? `${fullName} · 本次无需该任务`
          : status === "done"
            ? `${fullName} · 本阶段已完成`
            : status === "active"
              ? `${fullName} · 正在处理（可并行）`
              : `${fullName} · 等待`;
    });

    if (state.cancelled) {
      this.dispose();
      return;
    }
    this.root.hidden =
      state.complete && this.revealing && this.root.dataset.mode === "refinement" && !state.error;
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.state.cancel();
    this.life.abort();
    this.stopLoops();
    if (this.revealTimer !== undefined) clearTimeout(this.revealTimer);
    if (this.renderer) sessions.delete(this.renderer);
    this.root.remove();
  }
}
