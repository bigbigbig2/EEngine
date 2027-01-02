# EEngine 全引擎诊断与物理标定工具链

EEngine 诊断遵循 **按需捕获、生产零常驻税、语义自证、复用成熟外部工具** 原则，严格区分 `actual_captured` / `independent_replay` / `posthoc_recomputed` / `semantic_mismatch` / `unavailable` 五类来源。

## 核心统一入口

1. **全引擎一键物理标定与空间排错（主入口）**：
   - `node tools/diagnostics/calibrate.mjs --scene lone-monk --render-cycles --split-direct --debug-views gi-validity,optical-classification,gi-world-geometry,energy-closure-error`
   - 串联：`EcpAuditReadback`（带 `EcpQuantityKind` 物理量纲与 `provenance`）→ `oracles/t1-cycles/render_aov_bundle.py`（Blender Cycles 5.3 Full-AOV 物理参考 + 紧凑 SHA-256 身份哈希校验与 Cycles 自闭合验算）→ `calibrate-aov.py`（按物理量纲匹配指标：HDR-FLIP/PU21、CIEDE2000、法线角度误差、欧氏深度误差；Stage A/B/C 能量闭合；5 模自动 ROI 发现；`tev` 多层 `.exr`）→ `inspect_pixel_pipeline`（ROI 峰值单像素全管线透视）→ `rerun-bridge.py`（导出 `.rrd` 供 Rerun 三维探针/体素/相机时间轴检查）。
   - 支持 `--dynamic-frames N` 同步相机/太阳轨迹 + `video-metrics.py`（ColorVideoVDP JOD、最差帧误差图、时域闪烁）。
2. **WebGPU GPU 帧级内省**：
   - `node tools/diagnostics/webgpu-inspector-client.mjs`（对接 WebGPU Inspector MCP，支持 `capture_frames`、`get_render_graph`、`read_texture`、`read_buffer`、`analyze_performance`）。
3. **实时 ECP 交互与硬件时间戳剖析**：
   - `npm run ecp -- --help`（调试视图、`inspect_pixel_pipeline`、`spatial_snapshot`、`perf capture`、`perf audit_memory`、`arch audit_framegraph`）。
   - `npm run bench -- --out .local/validation/new-run --scenes atrium`（纯生产无诊断税性能基准）。
4. **底层硬件与专用工具**：
   - `npm run gpu-oracle -- --list`（经机器独占锁串行运行的定点 GPU 合同测试）。
   - `tools/audit/` 仅保留 4 项不可替代底层工具：`arch-audit.mjs`、`nsight-bridge.mjs`、`shader-isa-audit.mjs`、`perfetto-trace-audit.py`。

## 安全与纪律

- 所有 GPU 任务必须走机器独占锁（`tools/ecp/gpu-lock.mjs`）严格串行执行，设备异常立即停机。
- 性能计时（`perf capture` / `bench`）与重型诊断捕获（`lightingTerms` / `captureTaps` / `debugView`）严格分离。
- 唯一架构与审计依据：[产品目标](../../docs/PRODUCT.md)、[第一阶段全引擎审计](../../docs/STAGE1_ENGINE_AUDIT.md)、[大一统架构 v2](../../docs/ARCHITECTURE.md)、[协作规则](../../AGENTS.md)。
