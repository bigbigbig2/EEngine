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
export type LoadingObservation = {
  firstCompleted: boolean;
  fullMaterialCompleted: boolean;
  bootstrap: boolean;
  pipelines?: { active: number; queued: number; completed: number; failed: number };
  textures?: { activeBatches: number; cookedTasks: number; failure: string | null };
  refinement?: {
    epoch: number;
    phase: string;
    error: string | null;
    geometryTarget: boolean;
    texturesFull: boolean;
    vsmValid: boolean;
  } | null;
};

/** Real startup milestones. Percent is completed startup requirements, not an
 * estimate of download bytes, elapsed work or remaining time. */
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

  get progress(): number {
    if (this.complete) return 100;
    const required = [...this.stages].filter(([, status]) => status !== "skipped");
    const finished = required.filter(([, status]) => status === "done").length;
    return Math.min(99, Math.floor((finished / required.length) * 100));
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
    if (![...this.tasks.values()].some((other) => other.stage === task.stage))
      this.stages.set(task.stage, "done");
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
    const compiling = Boolean(value.pipelines && value.pipelines.active + value.pipelines.queued > 0);
    const texturing = Boolean(value.textures?.activeBatches);
    if (compiling) this.stages.set("pipelines", "active");
    if (texturing) this.stages.set("materials", "active");

    // Only completed scene work opens the curtain. Submission counters, empty
    // queues, prepare() return and RAF ticks cannot satisfy this condition.
    if (value.firstCompleted) {
      this.revealed = true;
      // Fast startup ends at the first completed scene frame, including the
      // deliberate bootstrap material path. View convergence is background
      // work and must never become a new startup admission requirement.
      this.complete = true;
      this.stages.set("frame", "done");
      // A completed frame proves its actual scene dependencies were consumed;
      // it does not prove every source model or every texture mip is resident.
      if (![...this.tasks.values()].some((task) => task.stage === "geometry"))
        this.stages.set("geometry", "done");
      if (!compiling) this.stages.set("pipelines", "done");
      if (value.fullMaterialCompleted && !texturing) this.stages.set("materials", "done");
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
      this.detail = "正在准备当前场景的纹理产品";
      this.count = `已完成 ${value.textures!.cookedTasks} 项 · ${value.textures!.activeBatches} 批进行中`;
    } else if (compiling) {
      this.current = "pipelines";
      this.detail = "正在编译实际场景与效果所需管线";
      this.count = `已完成 ${value.pipelines!.completed} 项 · ${value.pipelines!.active} 项进行中 · ${value.pipelines!.queued} 项排队`;
    } else {
      const task = [...this.tasks.values()].at(-1);
      this.current = task?.stage ?? "frame";
      this.detail = task?.detail ?? "等待第一张场景画面完成";
      if (!task) this.stages.set("frame", "active");
      this.count = "";
    }
  }
}
