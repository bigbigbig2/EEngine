import type { Renderer, RendererInitializeOptions, Scene } from "../../engine/src/index.ts";
import { LOADING_STAGES, LoadingState, type LoadingMode, type LoadingStage } from "./loading-state.ts";
import "./loading-screen.css";

const THEME_STORAGE_KEY = "eengine-panel-theme";

const STAGE_SHORT_LABELS: Record<LoadingStage, string> = {
  environment: "环境",
  assets: "资源",
  geometry: "几何",
  materials: "材质",
  pipelines: "管线",
  frame: "首帧",
  refinement: "细化"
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

const sessions = new WeakMap<Renderer, ExampleLoadingScreen>();
export function loadingFor(renderer: Renderer): ExampleLoadingScreen | undefined {
  return sessions.get(renderer);
}

/** Browser-owned presentation. Does not change Renderer configuration or submit
 * GPU work. One visible-only 250ms startup observer; 1s after startup completion. */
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
  private readonly stages: HTMLElement[];
  private readonly life = new AbortController();
  private started = performance.now();
  private renderer: Renderer | undefined;
  private initialized = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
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
          <div class="els-step-line">
            <span class="els-dot" aria-hidden="true"></span>
            <span class="els-index"></span>
          </div>
          <strong class="els-title"></strong>
        </div>
        <span class="els-percent"></span>
      </div>
      <div class="els-track" role="progressbar" aria-label="当前任务正在进行"><span class="els-fill"></span></div>
      <div class="els-stages" aria-label="启动阶段"></div>
      <p class="els-detail" role="status" aria-live="polite"></p>
      <div class="els-meta"><p class="els-count"></p><span class="els-clock"></span></div>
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
      },
      { signal: this.life.signal }
    );
    this.selection.addEventListener("click", () => options.chooseFile?.(), { signal: this.life.signal });
    this.root
      .querySelector(".els-retry")!
      .addEventListener("click", () => location.reload(), { signal: this.life.signal });

    const stagesHost = this.root.querySelector(".els-stages")!;
    this.stages = LOADING_STAGES.map(([id, fullName]) => {
      const item = document.createElement("div");
      item.className = "els-stage";
      const bar = document.createElement("span");
      bar.className = "els-stage-bar";
      bar.setAttribute("aria-hidden", "true");
      const text = document.createElement("span");
      text.className = "els-stage-label";
      text.textContent = STAGE_SHORT_LABELS[id];
      item.append(bar, text);
      item.title = `${fullName} · 等待真实任务`;
      stagesHost.append(item);
      return item;
    });

    // Sync live theme changes from ExampleDebugPanel.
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

    // Loading owns interaction until a real completed frame. Keep keyboard
    // focus out of the still-initializing scene controls without hiding canvas
    // or suspending the host's ordinary rendering work.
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
    try {
      const value = await run();
      if (generation === this.generation) this.state.finish(token);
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
    if (!this.stopped && this.renderer === renderer) this.initialized = true;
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
    // A failed page may release its Renderer; keep the actual failure visible.
    if (!this.state.error) this.dispose();
  }

  private schedule(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped || this.state.error || document.hidden || this.state.waitingForInput) return;
    this.timer = setTimeout(
      () => {
        try {
          this.tick();
        } catch (error) {
          this.fail(error);
        }
        this.schedule();
      },
      this.state.complete || this.entered ? 1000 : 250
    );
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
      // Detailed startup reports copy compilation history and resource reports;
      // stop reading them once startup has finished or the user enters a limited view.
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
        refinement
      });
    }
    this.paint();
  }

  private paint(): void {
    if (this.stopped) return;
    const { state } = this;
    const index = LOADING_STAGES.findIndex(([id]) => id === state.current);
    const text = state.error
      ? "加载失败"
      : state.waitingForInput
        ? "等待选择模型"
        : LOADING_STAGES[index]![1];
    this.title.textContent = text;
    this.indexEl.textContent = `${String(index + 1).padStart(2, "0")} / 07`;
    if (this.detail.textContent !== state.detail) this.detail.textContent = state.detail;
    this.count.textContent = state.complete
      ? "首帧已就绪 · 后续细化继续在后台进行"
      : state.count || `启动任务 ${state.completedStages} / ${state.requiredStages} 项完成`;
    this.percentEl.textContent = `${state.progress}%`;
    this.root.style.setProperty("--els-progress", `${state.progress}%`);
    this.clock.textContent = state.waitingForInput
      ? "等待输入"
      : `${((performance.now() - this.started) / 1000).toFixed(1)} s`;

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
    this.trackEl.setAttribute("aria-valuenow", String(state.progress));
    this.trackEl.setAttribute(
      "aria-valuetext",
      state.complete
        ? "首帧启动完成，100%；后续细化继续在后台进行"
        : `启动任务 ${state.completedStages} / ${state.requiredStages} 项完成，${state.progress}%`
    );

    this.stages.forEach((element, idx) => {
      const [id, fullName] = LOADING_STAGES[idx]!;
      const status = state.stages.get(id);
      element.dataset.state = status;
      element.title =
        status === "skipped"
          ? `${fullName} · 本次无需该任务`
          : status === "done"
            ? `${fullName} · 本阶段任务已完成`
            : status === "active"
              ? `${fullName} · 正在处理`
              : `${fullName} · 等待实际任务`;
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
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (this.revealTimer !== undefined) clearTimeout(this.revealTimer);
    if (this.renderer) sessions.delete(this.renderer);
    this.root.remove();
  }
}
