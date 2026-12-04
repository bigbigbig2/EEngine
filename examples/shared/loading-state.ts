export const LOADING_STAGES = [
  ["environment", "初始化运行环境", "RUNTIME"],
  ["assets", "读取场景资源", "ASSETS"],
  ["geometry", "准备场景与几何", "GEOMETRY"],
  ["materials", "准备材质与纹理", "MATERIALS"],
  ["pipelines", "准备渲染管线", "PIPELINES"],
  ["frame", "生成首帧画面", "FIRST FRAME"],
  ["refinement", "细化当前视角", "REFINEMENT"]
] as const;

export type LoadingStage = (typeof LOADING_STAGES)[number][0];
export type StageStatus = "waiting" | "active" | "done" | "skipped";
export type LoadingMode = "procedural" | "cooked" | "raw" | "selection";

export type LoadingStartupMilestones = {
  initializeReadyAtMs?: number | null;
  publicationBuildMs?: number | null;
  textureProductsMs?: number | null;
  nativeMaterialsMs?: number | null;
  firstPrepareReadyAtMs?: number | null;
  firstSubmittedAtMs?: number | null;
};

export type LoadingObservation = {
  firstCompleted: boolean;
  fullMaterialCompleted: boolean;
  bootstrap: boolean;
  pipelines?: {
    active: number;
    queued: number;
    completed: number;
    failed: number;
    activeLabel?: string | null;
  };
  textures?: {
    activeBatches: number;
    completedBatches?: number;
    cookedTasks: number;
    failure: string | null;
  };
  startup?: LoadingStartupMilestones | null;
  refinement?: {
    epoch: number;
    phase: string;
    error: string | null;
    geometryTarget: boolean;
    texturesFull: boolean;
    vsmValid: boolean;
  } | null;
};

/**
 * Startup stage weights summing to 100 on cooked/raw scenes.
 * - `environment` = 14, `assets` = 14 -> exact 14% / 28% after first two milestones.
 * - `pipelines` = 30 -> reflects real WebGPU shader compilation weight with continuous sub-progress.
 * - `refinement` = 0 -> post-first-frame background convergence, never blocks startup completion.
 */
const STARTUP_STAGE_WEIGHTS: Record<LoadingStage, number> = {
  environment: 14,
  assets: 14,
  geometry: 16,
  materials: 16,
  pipelines: 30,
  frame: 10,
  refinement: 0
};

/** Real startup milestones & parallel sub-stage progress.
 * Every percentage point derives strictly from observed engine completion — never timers. */
export class LoadingState {
  readonly stages = new Map<LoadingStage, StageStatus>(LOADING_STAGES.map(([id]) => [id, "waiting"]));
  readonly tasks = new Map<symbol, { stage: LoadingStage; detail: string }>();
  mode: LoadingMode;
  error: string | null = null;
  cancelled = false;
  revealed = false;
  complete = false;
  waitingForInput: boolean;
  detail = "准备本次运行环境";
  count = "";
  current: LoadingStage = "environment";
  observation: LoadingObservation | null = null;

  pipelineCompleted = 0;
  pipelineActive = 0;
  pipelineQueued = 0;
  pipelinePeakTotal = 0;
  pipelineLabel: string | null = null;
  textureCooked = 0;
  textureActiveBatches = 0;
  frameSubmitted = false;

  private maxObservedProgress = 0;

  get progress(): number {
    if (this.complete) return 100;
    let totalWeight = 0;
    let earnedWeight = 0;
    for (const [id, status] of this.stages) {
      const weight = STARTUP_STAGE_WEIGHTS[id];
      if (weight <= 0 || status === "skipped") continue;
      totalWeight += weight;
      if (status === "done") {
        earnedWeight += weight;
      } else if (status === "active") {
        const frac = this.stageFraction(id);
        if (frac !== null && frac > 0) {
          earnedWeight += weight * Math.min(0.98, frac);
        }
      }
    }
    if (totalWeight <= 0) return 0;
    const computed = Math.min(99, Math.floor((earnedWeight / totalWeight) * 100));
    if (computed > this.maxObservedProgress) {
      this.maxObservedProgress = computed;
    }
    return this.maxObservedProgress;
  }

  /** Real fractional progress in [0, 1] for a stage, or `null` when actively working without a known total. */
  stageFraction(id: LoadingStage): number | null {
    const status = this.stages.get(id);
    if (status === "done") return 1;
    if (status === "waiting" || status === "skipped") return 0;
    if (id === "pipelines") {
      const liveTotal = this.pipelineCompleted + this.pipelineActive + this.pipelineQueued;
      const denom = Math.max(liveTotal, this.pipelinePeakTotal);
      if (denom > 0) return Math.min(0.98, this.pipelineCompleted / denom);
      return null;
    }
    if (id === "frame") {
      return this.frameSubmitted ? 0.6 : null;
    }
    return null;
  }

  /** Concise truthful per-lane status string for parallel swimlanes. */
  stageMeta(id: LoadingStage): string {
    const status = this.stages.get(id);
    if (id === "refinement" && !this.complete) return "首帧后";
    if (status === "skipped") return "跳过";
    if (status === "done") return "完成";
    if (status === "waiting") {
      if (id === "pipelines" && this.pipelineCompleted > 0) {
        return `已预热 ${this.pipelineCompleted}`;
      }
      return "等待";
    }
    if (id === "pipelines") {
      const total = Math.max(this.pipelineCompleted + this.pipelineActive + this.pipelineQueued, this.pipelinePeakTotal);
      return total > 0 ? `${this.pipelineCompleted} / ${total}` : "编译中";
    }
    if (id === "materials" && (this.textureCooked > 0 || this.textureActiveBatches > 0)) {
      return this.textureActiveBatches > 0
        ? `${this.textureCooked} 项 · ${this.textureActiveBatches} 批`
        : `${this.textureCooked} 项`;
    }
    if (id === "frame") {
      return this.frameSubmitted ? "GPU 渲染中" : "提交首帧";
    }
    return "进行中";
  }

  get activeStages(): LoadingStage[] {
    const active: LoadingStage[] = [];
    for (const [id, status] of this.stages) {
      if (status === "active") active.push(id);
    }
    return active;
  }

  get completedStages(): number {
    return [...this.stages.values()].filter((status) => status === "done").length;
  }

  get requiredStages(): number {
    return [...this.stages.values()].filter((status) => status !== "skipped").length;
  }

  constructor(mode: LoadingMode) {
    this.mode = mode;
    this.waitingForInput = mode === "selection";
    if (mode === "procedural") this.stages.set("assets", "skipped");
    if (this.waitingForInput) {
      this.current = "assets";
      this.detail = "请选择 GLB 模型，随后开始加载";
    }
  }

  begin(stage: LoadingStage, detail: string): symbol {
    const token = Symbol(stage);
    if (this.error || this.cancelled) return token;
    this.waitingForInput = false;
    this.tasks.set(token, { stage, detail });
    this.stages.set(stage, "active");
    this.current = stage;
    this.detail = detail;
    return token;
  }

  finish(token: symbol): void {
    const task = this.tasks.get(token);
    if (!task || this.error || this.cancelled) return;
    this.tasks.delete(token);
    if (![...this.tasks.values()].some((other) => other.stage === task.stage)) {
      this.stages.set(task.stage, "done");
    }
  }

  fail(error: unknown): void {
    if (this.cancelled || this.error) return;
    this.error =
      error instanceof Error
        ? error.message
        : error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : String(error);
    this.detail = this.error;
    this.count = "";
  }

  cancel(): void {
    this.cancelled = true;
    this.tasks.clear();
  }

  observe(value: LoadingObservation): void {
    if (this.cancelled || this.error) return;
    this.observation = value;
    if (value.textures?.failure || value.refinement?.phase === "failed") {
      this.fail(value.textures?.failure ?? value.refinement?.error ?? "场景准备失败");
      return;
    }
    if (value.refinement?.phase === "cancelled") {
      this.cancel();
      return;
    }

    const startup = value.startup ?? null;
    if (value.pipelines) {
      this.pipelineCompleted = value.pipelines.completed;
      this.pipelineActive = value.pipelines.active;
      this.pipelineQueued = value.pipelines.queued;
      this.pipelineLabel = value.pipelines.activeLabel ?? null;
      const total = value.pipelines.completed + value.pipelines.active + value.pipelines.queued;
      if (total > this.pipelinePeakTotal) this.pipelinePeakTotal = total;
    }
    if (value.textures) {
      this.textureCooked = value.textures.cookedTasks;
      this.textureActiveBatches = value.textures.activeBatches;
    }
    if (startup?.firstSubmittedAtMs != null) {
      this.frameSubmitted = true;
    }

    const compiling = Boolean(value.pipelines && value.pipelines.active + value.pipelines.queued > 0);
    const texturing = Boolean(value.textures?.activeBatches);

    // Promote real completed engine sub-milestones even while an outer `prepare()` promise is still awaiting pipelines.
    if (startup?.initializeReadyAtMs != null && !this.hasPendingTask("environment")) {
      this.stages.set("environment", "done");
    }
    if (startup?.publicationBuildMs != null) {
      this.stages.set("geometry", "done");
    }
    if (texturing) {
      this.stages.set("materials", "active");
    } else if (startup?.nativeMaterialsMs != null) {
      this.stages.set("materials", "done");
    }
    if (compiling) {
      this.stages.set("pipelines", "active");
    } else if (
      startup?.firstPrepareReadyAtMs != null ||
      (value.pipelines && value.pipelines.completed > 0 && startup?.nativeMaterialsMs != null)
    ) {
      this.stages.set("pipelines", "done");
    } else if (this.stages.get("pipelines") === "active") {
      // Initial device-only pipeline batch finished while still awaiting scene assets/geometry.
      this.stages.set("pipelines", "waiting");
    }

    // Only completed scene work opens the curtain.
    if (value.firstCompleted) {
      this.revealed = true;
      this.complete = true;
      this.stages.set("frame", "done");
      if (!this.hasPendingTask("geometry") || startup?.publicationBuildMs != null) {
        this.stages.set("geometry", "done");
      }
      if (!compiling) this.stages.set("pipelines", "done");
      if ((value.fullMaterialCompleted || startup?.nativeMaterialsMs != null) && !texturing) {
        this.stages.set("materials", "done");
      }
      this.current = "refinement";
      if (value.bootstrap) {
        this.detail = "正在准备完整材质";
        this.stages.set("refinement", "active");
      } else if (value.refinement?.phase === "limited") {
        this.detail = "当前视角受容量限制 · 可继续观察";
        this.stages.set("refinement", "active");
      } else if (value.refinement?.phase === "view-settled") {
        this.detail = "当前视角已收敛";
        this.stages.set("refinement", "done");
      } else if (value.refinement) {
        const pending = [
          !value.refinement.geometryTarget && "几何",
          !value.refinement.texturesFull && "纹理",
          !value.refinement.vsmValid && "阴影"
        ].filter(Boolean);
        this.detail = `当前视角细化中${pending.length ? ` · ${pending.join(" / ")}` : ""}`;
        this.stages.set("refinement", "active");
      } else {
        this.detail = "首帧已完成 · 场景持续渲染";
        this.stages.set("refinement", "skipped");
      }
      this.count = "";
      return;
    }

    if (texturing) {
      this.current = "materials";
      this.detail = "正在解码并准备材质纹理";
      this.count = `纹理已完成 ${value.textures!.cookedTasks} 项 · ${value.textures!.activeBatches} 批进行中`;
    } else if (compiling) {
      this.current = "pipelines";
      const labelSuffix = this.pipelineLabel ? ` · ${this.pipelineLabel}` : "";
      this.detail = `正在并发编译渲染管线${labelSuffix}`;
      const total = Math.max(
        value.pipelines!.completed + value.pipelines!.active + value.pipelines!.queued,
        this.pipelinePeakTotal
      );
      this.count = `着色器管线 ${value.pipelines!.completed} / ${total} · ${value.pipelines!.active} 项并行编译 · ${value.pipelines!.queued} 项排队`;
    } else if (this.frameSubmitted || startup?.firstPrepareReadyAtMs != null) {
      this.current = "frame";
      this.stages.set("frame", "active");
      this.detail = this.frameSubmitted ? "首帧已提交 GPU，等待渲染完成" : "管线已就绪，正在生成首帧画面";
      this.count = "";
    } else {
      const task = [...this.tasks.values()].find((t) => this.stages.get(t.stage) !== "done");
      this.current = task?.stage ?? "frame";
      this.detail = task?.detail ?? "等待第一张场景画面完成";
      if (!task) this.stages.set("frame", "active");
      this.count = "";
    }
  }

  private hasPendingTask(stage: LoadingStage): boolean {
    for (const task of this.tasks.values()) {
      if (task.stage === stage) return true;
    }
    return false;
  }
}
