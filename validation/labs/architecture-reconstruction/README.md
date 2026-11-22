# Architecture Reconstruction：L4 生产链资格采集宿主

现有示例 + DevTools + ResourceAccounting 的薄采集宿主：不创建第二个 Renderer，不改变资产、相机、SSE、效果或分辨率。独立 Chrome profile、1080p、DPR 1；所有实际配置写入 raw。用于 [VALIDATION](../../../docs/VALIDATION.md) 的 L4 Qualification（V6 收敛的同条件 ABBA 配对即由此产生）。

## 运行

```powershell
npm --prefix engine run build:test      # run.mjs 会校验测试产物身份，过期即拒绝
node validation/labs/architecture-reconstruction/run.mjs --scene=bistro --target="<实际 GPU 型号>" --frames=600 --warmup=120
```

- 场景：`bistro`（默认基线）、`sponza`、`dungeon`；资产缺失只记 missing，不自动 cook。
- `--target` 必须显式传实际型号；默认字符串 `RTX 2060 SUPER` 只是历史目标，`targetMatched=false` 不代表失败。
- 输出：`.local/validation/reconstruction/phase0/<ISO-run-id>-<scene>/`，已存在 raw 的目录拒绝复用；`summary.json` 分正常与 timestamp 汇总，stage P95 不相加。
- GPU 作业严格串行；同一 Chrome 进程内的 `--cold-repeats` 仍是 warm driver cache，不能称 driver-cold。

## 常用诊断开关（只用于归因，不混入正式配对）

| 开关 | 用途 |
| --- | --- |
| `--motion=sweep [--sweep-warmup=384]` | 按提交帧号的横移 + 偏航；预热不等于收敛 |
| `--motion=round-trip --frames=768` | Bistro 往返路径，可配 `--vt-pool-mib=c,l,s`、`--trace-shadow-pages` |
| `--vsm-headers [--vsm-repaint]` | 采集 VSM 失效/脏页/选中计数；repaint 为强制作业对照 |
| `--geometry-replay [--replay-from=<json>]` | 固定 VG 页发布序列的配对对照 |
| `--trace-vt-copies` | 冷流式 VT atlas copy 观察 |
| `--gi=0\|1\|quality` | 追加示例 `?gi=`（Dungeon 示例默认开；Bistro 示例默认开，但本脚本不带 `--gi` 时传 `gi=0`，与历史基线一致；Sponza 不接受）；发布 `renderState` GI 证据的示例只在 GI 世界 live 后计 warmup。所有场景都追加 `renderScale=1`（Sponza / Bistro 交互默认 0.75 + FSR3） |

Unknown（Worker self time、每资源 VRAM、DRAM 流量等）不补猜值。单元验证：`node --test engine/tests/unit/architecture-ledger.test.mjs validation/tests/architecture-reconstruction-summary.test.mjs`；真实 GPU 生命周期：`node tools/gpu-oracle.mjs framegraph-lifecycle`。V6 实测结论见 [V6 收敛记录](../../../docs/history/implementation/eengine-v6-overall-convergence-2026-11.md)。
