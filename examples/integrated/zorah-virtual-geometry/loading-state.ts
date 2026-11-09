/** Describes loading work, not source coverage or image-quality qualification. */
export function zorahLoadingStatus(input: {
  readonly paused: boolean;
  readonly attaching: boolean;
  readonly pendingModels: number | null;
  readonly pendingPages: number;
  readonly stagedPages: number;
  readonly refinementPhase: string | null;
  readonly error: string | null;
}): string {
  if (input.error) return "渲染已停止 · " + input.error;
  if (input.paused) return "渲染已暂停 · 加载进展取决于后续提交";
  if (input.attaching) return "读取完整场景目录";
  if (input.pendingModels === null) return "目录已挂接 · 正在准备完整场景粗层";
  if (input.pendingModels > 0) return `目录已挂接 · 完整粗层还有 ${input.pendingModels} 个模型待准备`;
  if (input.pendingPages > 0 || input.stagedPages > 0) {
    return `模型已准备 · 当前视角几何页 ${input.pendingPages} 项待服务，${input.stagedPages} 项待发布`;
  }
  if (input.refinementPhase === "limited") return "当前视角受容量限制 · 请查看运行状态";
  if (input.refinementPhase === "view-settled") return "当前视角需求已收敛 · 不代表源画质已验证";
  return "粗层已准备 · 等待当前视角细节需求观察";
}
