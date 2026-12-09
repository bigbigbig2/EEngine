---
id: audits/baseline-2026-12/ledger
state: history
---

# 00-EEngine 全面渲染与性能体检总账（Baseline 2026-12）

> **历史资料（2026-12-09 起）**：本总账为人工撰写结论，不再作为验收依据；渲染缺陷的检出、归因与门禁以 [渲染诊断 v3](../../workstreams/render-diagnostics-v3.md) 的用例台账为准（见 [验证入口](../../../VALIDATION.md)）。

> **体检基线提交**：`42ed4b4d`（ECP v2 零生产开销审计通道 + 5 层诊断工具链底座；全程不改引擎算法，纯客观取证）
> **实机硬件与黄金真值工具栈**：
> - **GPU 硬件**：NVIDIA GeForce GTX 1650 Ti（4 GB VRAM，Turing）+ **NVIDIA Nsight Graphics 2026.4.1**（`ngfx.exe` GPU Trace Profiler + `ngfx-mcp.exe` 实测 93 项硬件 PMU 计数器）
> - **离线编译器**：Naga WGSL → SPIR-V → **AMD RGA 2.13 (`gfx1100`)** 全层 **49 / 49** 核心计算着色器（0 错误）
> - **物理渲染真值**：**Blender 5.3.0 Cycles CUDA** 14-Part 线性 16f EXR（96 spp，`gi-lab` 5 机位 + 1.2 m `ContactAO_1m2` + `BaseColor` + `direct-only` + ON/OFF 隔离消融）
> - **时域感知评测**：**PyTorch CUDA ColorVideoVDP (SIGGRAPH 2024 JOD)** + 引擎速度/实例 ID Motion-Warp 残差（3 大实景 × 4 轨迹 = 12 组 60fps 序列）+ 1:1 `256×256` 显微镜逐帧目视核验
> - **三大综合实景矩阵**：`simready-warehouse`（室内工业仓 / 22,067 实例 / 890 万三角面 / ReSTIR Mode A / 环氧地板 / 2-Pass TSR）、`sponza`（室外天光→室内深拱廊 6+ 档动态范围 / VSM+GI+AO / 1-Pass TAA）、`bistro-texture-compression`（室外街区 / 重型 VT 流式 / 太阳 `soft-pcss` / `rain-day` 湿滑石板 SSSR / 1-Pass TAA）

---

## 1. 全景体检总评与 12 模块（M01–M12）三支柱评分卡

> **核心总体结论**：EEngine 已经具备极有野心的现代 WebGPU Native 架构骨架（GPU-Driven 虚拟几何 + Split MRT + VSM + ReSTIR DI + ScreenProbe/SurfaceCache GI + SSSR/MirrorSDF + 2-Pass NativeTSR），但**三大支柱（架构 · 极致性能 · 顶级 AAA 画质）在 L0–L7 全层存在深度耦合的系统性失血与光学破口**——**12 个模块全部评定为 `FAIL`**。
> 更关键的是，通过 5 层闭环真机剖析，我们彻底推翻了“肉眼瞎调参数”或“算力/显存带宽已达极限”的误判：
> 1. **性能真相**：GTX 1650 Ti 真机 Nsight 证明三实景**既非算力受限、也非显存带宽受限**（`DRAM = 4.4–5.4%`、`L2 = 4.0–5.0%`），真正扼杀性能的是 **Dispatch/Barrier 气泡空转**（Bistro `gr_active` 仅 `38.5%`、61.5% 时间 GPU 干等！）、**3,275–3,720 次/窗口高频细碎调度**、**4 个硬件 Scratch 溢出 + 9 个高 VGPR/SGPR 内核**（Warehouse `cs_reg_stall = 9.39%`）、**Bistro `soft-pcss` 跨页发散 (`2.381 ms`)**、**Sponza `GI/world birth` 周期尖峰 (`3.049 ms`)**、以及 **L2 纹理命中率全线跌破 `< 50%`** 与 **HZB 负优化（Sponza 反慢 `+9.2%..+13.8%`）**！
> 2. **画质真相**：此前所有难以定位的视觉缺陷（画面发灰、暗部发闷、物体发飘、圆柱黑条纹、薄墙漏光、拱廊变黑、光泽地板拖影、静态突然闪黑、随机 `16,120` 巨型萤火虫）**全部对应到精确行号级数学/物理/状态机硬 Bug**，而非调参问题！

| 模块 | 归档档案 | 层级 | 架构健康 | 极致性能 | AAA 视觉 | 综合评级 | 核心一票否决项（P0 致命缺陷） |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **M01** | [01-M01-FrameGraph与静态架构.md](01-M01-FrameGraph与静态架构.md) | L0 | `FAIL` | `FAIL` | — | **`FAIL`** | 瞬态纹理别名复用 **`0%`**（usage 严格位等）；`GPUCommandContext↔GraphicsContext` 贡献 183/274 循环依赖 |
| **M02** | [02-M02-冷启动-CPU步调与VRAM浸泡.md](02-M02-冷启动-CPU步调与VRAM浸泡.md) | L0 | `FAIL` | `FAIL` | `WARN` | **`FAIL`** | Frame 0→1 `internal-resize` 历史重置风暴（多达 20 次）；Warehouse 首帧 **`35.7 s`** / 273 次 V8 GC；`GiWorldSdf.ts:479` 无 Fence 销毁 UAF 风险；热循环 5× `JSON.stringify`/帧 |
| **M03** | [03-M03-虚拟几何-VisBuffer-光栅与HZB.md](03-M03-虚拟几何-VisBuffer-光栅与HZB.md) | L1 | `WARN` | `FAIL` | `WARN` | **`FAIL`** | Bistro GPU **`61.5%` 空转 (`SM 8.91%`)**；Sponza **HZB 开启反慢 `+9.2%..+13.8%`**；Warehouse 几何 5 Pass 吃 `3.22 ms`（46.6%）；Z-Cull 拒斥仅 `10.65%` |
| **M04** | [04-M04-虚拟纹理VT与纹理驻留.md](04-M04-虚拟纹理VT与纹理驻留.md) | L1 | `WARN` | `FAIL` | `FAIL` | **`FAIL`** | `virtual_texture.ts` **4 个硬数学 Bug**（各向异性平方截断、对角线崩塌 3 级 Mip、IGN 帧号写死 `0u` 静态颗粒、常驻忽略 `mipBias`）；Bistro **`26.9×` 上传放大（934.7 MiB / 34.8 MiB）**；L2 命中率全线 `< 50%` |
| **M05** | [05-M05-PBR材质-BRDF与白炉光学.md](05-M05-PBR材质-BRDF与白炉光学.md) | L2 | `WARN` | `WARN` | **`FAIL`** | **`FAIL`** | 白炉 **7/7 电介质全 FAIL**（掠射角无中生有 **`+83.11%`**，守恒函数 `eengine_ibl_diffuse_energy` 竟是 100% 死代码！）；**`RT2.y` 错写平滑顶点法线**；UNORM8 粗糙度 `r=0.04` 1 LSB 跳变 `-26%`；双面 TBN 反向 |
| **M06** | [06-M06-色彩管线-曝光与Tonemap.md](06-M06-色彩管线-曝光与Tonemap.md) | L2/L7 | `FAIL` | `PASS` | **`FAIL`** | **`FAIL`** | **`karis_untonemap` 奇点将 `3.44` 暴炸至 `16,120`**；3 实景 Post-TAA 负值 `33–206 px`；**GT7 `/2.5 (-1.32 EV)` 与 `keyValue=0.18` 标定错配压死画面发灰**；Sponza 曝光飙至 `287×` 撞死 `-11` |
| **M07** | [07-M07-太阳直接光-VSM阴影与BendSSS.md](07-M07-太阳直接光-VSM阴影与BendSSS.md) | L3 | `WARN` | **`FAIL`** | **`FAIL`** | **`FAIL`** | `authored` 太阳误乘大气透过率致 **`-28.0%` 暗、`R/B 1.80×` 暖偏**；`pillars` 圆柱 **`26.2%` 黑条纹**；**Bistro `soft-pcss` 耗 `2.381 ms`（12× Sponza）**；`deferred_sun_shadow_vsm_bendsss` **`48 B` Scratch 溢出** |
| **M08** | [08-M08-局部光-LocalVSM与ReSTIR-DI.md](08-M08-局部光-LocalVSM与ReSTIR-DI.md) | L3 | `WARN` | **`FAIL`** | **`FAIL`** | **`FAIL`** | Warehouse 局部光 **`1.080 ms`** + **`144–160 VGPR`** 推高 `cs_reg_stall = 9.39%`；Mode A 零时域复用 + 细货架禁用钳制导致 **60 Hz 沸腾**；VRS 把 100% 环氧地板强拖进 Fine；有色点光 `/luma` 偏亮 **`+32.5%`** |
| **M09** | [09-M09-屏幕空间AO与GI去重.md](09-M09-屏幕空间AO与GI去重.md) | L4 | `WARN` | `PASS` | **`FAIL`** | **`FAIL`** | `giEffectiveAoRadiusMeters` **暗砍半径 `3.43×` (`1.0→0.35 m`)** 致 5 机位全线洗白 **`+7.3%..+22.2%`**；`THIN_OCCLUDER_COMPENSATION=0` 致轮廓光晕；零时域历史 + 失配硬返 `1.0` 造细结构闪烁 |
| **M10** | [10-M10-全局光照GI全链路.md](10-M10-全局光照GI全链路.md) | L5 | **`FAIL`** | **`FAIL`** | **`FAIL`** | **`FAIL`** | **3 个 GI 着色器溢出（`592 B` / `201 VGPR + 272 B` / `48 B`）**；**Sponza birth query `3.049 ms` 尖峰**；**Warehouse GI 卡死 `65–95 s`**；**`thinwall` `6.47×–9.01×` 漏光**；**Sponza 拱廊 `73.6×` 塌暗**；**单帧 `active` 骤黑硬跳** |
| **M11** | [11-M11-镜面反射SSSR-MirrorSDF与IBL.md](11-M11-镜面反射SSSR-MirrorSDF与IBL.md) | L6 | **`FAIL`** | **`FAIL`** | **`FAIL`** | **`FAIL`** | **`r=0.25` 双重回退死区**（`67.1%` 归零、斑驳灰黑）与 **`r=0.05→0.50` `2.48×` 断崖**；GI 砍 `maxR→0.35` 致 **Sponza 白烧 `0.315 ms` 做 0 反射**；Bistro 雨天 `0.952 ms`；`work_args` 偏移 44 违反 WGSL 规范 |
| **M12** | [12-M12-时域重建TSR-TAA-透明大气与后处理.md](12-M12-时域重建TSR-TAA-透明大气与后处理.md) | L7 | **`FAIL`** | `WARN` | **`FAIL`** | **`FAIL`** | **12 组 CUDA ColorVideoVDP `10/12` 不达标**（Bistro `2.17` / Sponza `2.40` / Warehouse `4.29`）；SSSR 零 Reactive + 零反射 MV 致**光泽地板粘稠拖影**；OIT `+Inf→NaN`；`authored` 误开蓝雾废掉 `Sky-Only Early-Z`；Bloom 抬黑位 `+3.15 EV` |

---

## 2. 真机硬件剖析与全层 Shader ISA 核心发现汇总

### 2.1 三大综合实景 GTX 1650 Ti 真机 Nsight 93-PMU 硬件画像

| 真机硬件指标 | `simready-warehouse` (52s) | `sponza` (26s) | `bistro` (16s) | AAA 极致性能目标 | 瓶颈诊断 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| 稳态 GPU 帧耗 `gpuCommandMs` p50 | `6.904 ms` (`hostWall 10.65 ms`) | `4.722 ms` (`max 8.38 ms`!) | `8.874 ms` | `<= 6.0 ms` (960×540) | 第一热点分散在几何(WH)/GI尖峰(SP)/VSM(BI) |
| **GPU 忙碌率 (`gr__cycles_active`)** | `74.2%` | `78.0%` | **`38.5%` (`61.5%` 干等!)** | `>= 90%` | **严重 CPU/Barrier 气泡空转** |
| **SM 吞吐 (`sm__throughput`)** | `34.6%` | **`11.6%`** | **`8.91%`** | `>= 55%` | 极度波前饥饿 + 细碎 Dispatch |
| Compute Active Warps / Reg Stall | `32.9%` / **`9.39%`** | `12.7%` / `3.84%` | `13.0%` / `3.91%` | `>= 55%` / `< 3%` | `144–201 VGPR` + 4 个溢出内核扼杀占用率 |
| 100ms 窗口 Dispatch / Draw 次数 | `3,275 / 983` | `3,370 / 364` | **`3,720 / 323`** | `< 1,200` | Pass 碎片化严重，亟需合并与 Indirect 跳过 |
| **DRAM / L2 总带宽占比** | `5.4% / 5.0%` | `4.4% / 4.0%` | `4.8% / 4.5%` | — | **完全未撞显存墙**（优化空间巨大！） |
| **L2 纹理缓存命中率 (`l2 tex hit`)** | **`49.1%`** | **`47.25%`** | **`49.61%`** | `>= 75%` | VT Mip 数学 Bug + `soft-pcss` 随机旋转打碎局部性 |
| PCIe 写入吞吐（估算带宽） | `92.2 MiB (~835 MiB/s)` | `81.2 MiB (~832 MiB/s)` | `94.2 MiB (~837 MiB/s)` | `< 150 MiB/s` | 稳态仍在持续高额 CPU→GPU 上传 |

### 2.2 全层 49 着色器 RGA `gfx1100` 离线 ISA 致命清单（4 硬 FAIL 溢出 + 6 高 VGPR 崖壁 + 3 规范缺陷）

- **4 个真实硬件 Scratch 溢出（P0 必清）**：
  1. `gi_screen_probe_place`：**`592 B`**（`cands[9] 432 B + norms[9] 144 B + 16 B`）、`SGPR = 106`
  2. `gi_scene_query`：**`201 VGPR, 107 SGPR, 272 B`**（`pending[32] 256 B` + `192 B GiSceneHit` 按值透传）
  3. `deferred_sun_shadow_vsm_bendsss`：**`108 VGPR, 106 SGPR, 48 B`**（动态索引 `u/v/uw/vw` `4×vec3f = 48 B`）
  4. `gi_screen_probe_screen_trace`：**`48 B`**（动态索引 `offs5[5] 40 B → 48 B`）、`SGPR = 106`
- **6 个高寄存器 / LDS 崖壁（P0/P1）**：`deferred_local_direct` (`160 VGPR / 106 SGPR`)、`deferred_restir_modeA_full` (`144 VGPR`)、`deferred_restir_modeB_spatial` (`144 VGPR / 106 SGPR / 6656 B LDS`)、`deferred_env_gi_dir_ao` (`97 VGPR`)、`gi_edge_stabilize` (`94 VGPR / 106 SGPR / 11776 B LDS`)、`native_taa_1x` (`91 VGPR / 98 SGPR`, 含 `1600 B` 死 LDS)。
- **3 处 WGSL 规范违例 + 1 处测试入口污染**：`gi_scene_query.ts:735`（非法 swizzle 左值）、`gi_world_trace.ts:442`（缺尾 `return hit;`）、`SssrAbi.ts:37-50`（`work_args` 偏移 44 非 16B 对齐）、`gi_world_trace.ts:460-475`（生产模块夹带 `gi_world_trace_batch` 遮蔽 3 个着色器 ISA 审计）。

---

## 3. 跨模块因果链总图：八大肉眼症状（S1–S8）的 100% 根因闭环

| 用户肉眼痛点 | 涉及模块链 | 已验证的底层物理/源码根因（告别盲调！） |
| :--- | :--- | :--- |
| **S1：画面整体发灰、暗部发闷、高光不通透** | **M05 + M06 + M12** | **三重夹击**：① M05 电介质缺 `(1-E_spec)` 掠射凭空增亮 **`+83.1%`**（表面覆白雾）；② M06 默认 GT7 Tonemap 内部 `/2.5 (-1.32 EV)` 而曝光按 `0.18` 标定，把中灰压到 `sRGB 68/255`、P98 高光压死在 `146/255`；③ M12 默认 `scatter=0.08` Bloom 抬升暗部黑位高达 **`+3.15 EV`** |
| **S2：物体接地发飘、墙角缺乏接触实感** | **M09 + M10** | M09 `giEffectiveAoRadiusMeters` 在 GI 开启时**暗砍 AO 半径 `3.43×` (`1.0 → 0.35 m`)**，叠加 `d_mid` 扁平化与 10×10 过宽模糊，致 ContactAO 5 机位全线洗白 `+7..22%`（Cornell 开关仅变 `-2.12%`），且 `THIN_OCCLUDER_COMPENSATION=0` 反而打出轮廓亮晕 |
| **S3：曲面/圆柱出现垂直黑条纹 & 太阳偏暗偏黄** | **M05 + M07 + M10** | ① M05 `RT2.y` 错把平滑顶点法线写入几何平面法线槽位 → M07 VSM Receiver-Plane 斜率在 28 边圆柱边缘误差达 `3..10 texels >> 2.5` → **`26.2%` 受光面变黑条纹**；② M07 `authored` 太阳误乘地球大气透过率致直光 **`-28% / R:B 1.80×`** 暖偏，而 GI SurfaceCache 却吃未衰减原太阳导致直/间接光分裂 |
| **S4：室内漏光（薄墙穿透）与深拱廊死黑** | **M10 + M06** | ① `thinwall` 因 SurfaceCache `0.25/0.50 m > 0.22 m` 薄墙引发室外阳光哈希串扰（暗室漏光 **`6.47×–9.01×`**）；② Sponza 拱廊因 `0.50 m` 粗 SDF (`hitEps=0.24 m`) 膨胀封拱 + 低反照率 `0.16` 导致 GI 激活后骤暗 **`73.6×`**，逼迫 M06 曝光飙至 **`287×`** 撞死 `-11` |
| **S5：仓库货架 60 Hz 沸腾 & 环氧地板粘稠拖影** | **M08 + M11 + M12** | ① 沸腾：M08 ReSTIR Mode A 零时域复用 + 2×2 白噪声广播 + MegaLights 降噪在细货架 `nbr_cnt<3` 时**连萤火虫钳制一起关掉**；② 拖影：M11 SSSR 零 Reactive Mask 且 `r>=0.20` 关闭虚拟视差重投影，M12 TAA/TSR 纯用地板几何 MV 重投影倒影（Warehouse `slow_pan` `JOD=4.59`, P95 `32.5/255`） |
| **S6：金属粗糙度不连贯、`r=0.25` 灰黑噪声、雨天水坑缺口** | **M11 + M05** | ① M11 `r=0.25` (`alpha=0.0625`) 掉入 MirrorSDF (`<0.026`) 与 `gi_oct` (`<0.055`) 之间的**双重回退死区**，HiZ 未命中全吐 `0`，而 `r=0.50` 突跳至过亮 SH-L1 形成 **`2.48×` 断崖**；② `r=0.05` 铬球 `0.13 m` 起点外推（45% 半径）+ 逃逸射线重复乘 `sky_vis`；③ M05 线性 UNORM8 粗糙度在 `r=0.04` 1 LSB 跳 `-26%` |
| **S7：静止/移动画面突然单帧闪黑 & 偶发巨型闪烁亮斑** | **M10 + M06 + M12** | ① 单帧闪黑：M10 `GiRenderer.active` 在初始流式未完即硬切 `NATIVE_GI_UNRESOLVED_SKY=0.002`（无 Crossfade），实拍 Sponza `static_lock t=5→6 (Δ=38.5)` 与 Bistro `slow_pan t=7→8 (Δ=50.1)`；② 巨型亮斑：M06/M12 `karis_untonemap` 奇点将 `3.44` 暴炸成 **`16,120`** 并由 `lock_escape` 永久锁定在乒乓历史中，同时产出 `33–206` 负红像素 |
| **S8：加载漫长（35–95 s）、帧率上不去、贴图斜看模糊/闪烁** | **M02 + M03 + M04 + M07 + M10** | ① 冷启动：M02 管线编译墙（>8s）+ 20 次 `internal-resize` 风暴 + M10 Gen 1 全资产阻塞（Warehouse GI 卡死 **65–95 s**）；② 帧耗：M03 Bistro 61.5% GPU 空转 & Sponza HZB 反慢 `+13.8%` + M07 Bistro `soft-pcss 2.381 ms` + M10 Sponza `birth 3.049 ms` + M11 Sponza 白烧 `0.315 ms`；③ 贴图：M04 4 个 VT Mip 硬 Bug（斜看模糊 1.5–3 级、IGN `frame=0` 闪烁、Bistro `26.9×` 上传放大） |

---

## 4. 自底向上（L0 → L7）P0→P2 体系化重构路线图与硬退出门禁

> **重构铁律**：严格遵循 **L0 底座 → L1 几何/纹理 → L2 光学/色彩 → L3 直光/阴影 → L4 AO → L5 GI → L6 SSSR → L7 TSR/透明/后处理** 的物理因果顺序推进！**绝不在 L2 白炉/色彩未修、L5 GI 仍漏光/溢出的前提下盲调下游参数！** 每完成一个阶段必须跑通对应的 ECP v2 + Cycles + RGA + Nsight + ColorVideoVDP 硬退出门禁方可解锁下一阶段。

### Phase W1（L0 + L1 底座止血：消除空转、安全漏洞、HZB 反慢与 VT 数学错误）
- **改造范围**：M01 + M02 + M03 + M04
- **P0 核心动作**：
  1. **M02 内存安全与冷启动**：修复 `GiWorldSdf.ts:479` 无 Fence 销毁 UAF；修复 `RendererCore.ts:4054` `pendingDefaultView` 终结 Frame 0→1 `internal-resize` 重置风暴；清除每帧 5× `JSON.stringify`、TypedArray/DataView/BindGroup/Promise 热循环分配（消灭 273 次 V8 GC）。
  2. **M01 显存别名与去环**：按生命周期/格式/兼容集合修复 `FrameGraph.ts:599` 瞬态纹理别名复用（从 `0% → >= 45%`）；解耦 `GPUCommandContext ↔ GraphicsContext` 巨环。
  3. **M03 几何管线与 HZB**：查明并修复 Sponza HZB 开启反慢 `+9.2%..+13.8%` 的双遍冗余开销；合批细碎 Compute Dispatch 消除 Bistro `61.5%` GPU 气泡空转。
  4. **M04 虚拟纹理 4 个硬 Bug**：修复 `virtual_texture.ts` 各向异性平方截断、对角线导数崩塌、IGN `frame = 0u` 写死与常驻纹理忽略 `mipBias`；修通 Bistro `26.9×` 上传放大与 `vt-actual-mip` 调试视图。
- **阶段硬退出门禁**：
  - 3 实景首帧后 `internal-resize` 重置次数 **`= 0`**；V8 GC 停顿 `< 10 ms/min`；FrameGraph 瞬态 VRAM 复用 **`>= 45%`**；
  - Sponza HZB ON 比 OFF **净提速 `>= 10%`**；Bistro Nsight `gr_active >= 80%`、`L2 tex hit >= 70%`；Bistro VT 上传放大比 `< 3×`。

### Phase W2（L2 光学与色彩基石：终结“整体发灰”、白炉创生、萤火虫与负色域）
- **改造范围**：M05 + M06 + M12-R2/R4（色彩部分）
- **P0 核心动作**：
  1. **M05 白炉守恒与真几何法线**：全部 4 条 IBL 路径接入现成的 `eengine_ibl_diffuse_energy(E_spec)`，直接光加 `(1-F)`，清漆改查 DFG LUT；HW MRT 与 Compute Pass 1 向 `RT2.y` 严格写入**真实三角面平面法线**（顺带修复 `gi-lab` 圆柱端盖平滑法线）；`RT1.a` 改非线性编码消除 `-26%` 光泽阶梯；修复双面 TBN 手性与 HW MRT 植被 `is_underside`。
  2. **M06 色彩与曝光标定**：统一 GT7 Tonemap 与自动曝光中灰标定（消除 `/2.5` 错配与 `WeatherPresets +2.30 EV` 黑魔法）；重映射 32³ LogC LUT 起点；默认 Bloom 改物理守恒不抬黑位；补齐 FP16 预曝光域与 `+Inf` 防护（含 OIT `near_color` 与 `EnvironmentResolvePass`）。
  3. **M06/M12 TAA/TSR 数值安全**：将 TAA/TSR 空间滤波与历史裁剪约束在**去预曝光 Karis-RGB 3×3 凸包**内并硬限 `<= 0.9995`，禁止 `lock_escape` 越顶，一举消灭 `16,120` 永久萤火虫与 Rec.2020→709 负像素。
- **阶段硬退出门禁**：
  - **Stage 0 白炉 13/13 球 `PASS`（球心与真掠射 `∈ [0.98, 1.02]`，`max <= 1.02`）**；`gi-lab` 5/5 机位 Normal `< 1.5°`；
  - 全 3 实景 12 机位 Pre/Post-TAA **`NaN = 0, Inf = 0, Neg = 0, max <= 1.25 × pre_taa_max`**；
  - 中灰 `0.18` 经默认 Tonemap 稳定输出 `sRGB 115–120/255`，默认 Bloom 暗部抬升 `< 0.5/255`。

### Phase W3（L3 + L4 直接光、阴影与 ContactAO 精准校准）
- **改造范围**：M07 + M08 + M09
- **P0 核心动作**：
  1. **M07 太阳直光与 VSM**：`packPhysicalAtmosphereUniform` 区分 `source === "authored"`（直光与 GI 太阳标尺 100% 统一）；为 `soft-pcss` 加全亮/全黑早退 + 页边界限幅/降级联采样 + 空间相干旋转；展开 `u/v/uw/vw` 动态索引清零 `48 B` Scratch 并精简 `VsmPageEntry`（砍 9 个死字段）。
  2. **M08 局部光与 ReSTIR DI**：为 Mode A 接入轻量时域复用，解除 MegaLights 降噪中萤火虫钳制与 `nbr_cnt >= 3` 的错误绑定；拆分 `144–160 VGPR` 巨型内核、重构 VRS 分类器避免仓库环氧地板 100% 强进 Fine；移除 `LightDatabase.writeLightColor` 的 `/ luminance(color)`。
  3. **M09 ContactAO**：废除 `giEffectiveAoRadiusMeters` 暗砍半径 `3.43×`；启用 `THIN_OCCLUDER_COMPENSATION` 消除轮廓光晕、升级 `3×4` 时空旋转采样 + 收窄 `3×3` 半分辨率双边滤波；修复 Pass 2B 上采样失配硬返 `1.0` 并消除 `deferred_env_gi_dir_ao` `97 VGPR` 双内联。
- **阶段硬退出门禁**：
  - `gi-lab` `cornell / pillars / alcove` 纯受光区 `direct-only` 亮度误差 **`< ±5%`**、`R/B` 色偏 `< 3%`、`pillars` 黑条纹 **`< 1%`**；
  - Bistro `sun shadow mask` 从 **`2.381 ms → <= 0.60 ms`**；Warehouse 局部光总耗时从 **`1.080 ms → <= 0.55 ms`**、`cs_reg_stall < 4%`；
  - `gi-lab` 5/5 机位 ContactAO 对标 `ContactAO_1m2` **`LDR-FLIP <= 0.08`、能量比 `∈ [0.95, 1.05]`**，轮廓光晕清零；
  - `deferred_sun_shadow_vsm_bendsss` 与全部局部光/AO 内核 **`SCRATCH = 0 B, VGPR <= 96`**。

### Phase W4（L5 + L6 间接光 GI 与 SSSR 反射彻底重构）
- **改造范围**：M10 + M11
- **P0 核心动作**：
  1. **M10 GI 溢出清零、冷启动与漏光/塌暗治理**：
     - 流式化 `gi_screen_probe_place`（清 `592 B`）、精简 `gi_scene_query` 遍历命中（`201 VGPR → <= 80 VGPR`, `272 B → 0 B`）并平摊 Sponza `birth query`（消除 `3.049 ms` 尖峰）、清 `screen_trace` `48 B`；修复 2 处 WGSL 便携违例并剥离生产模块中的 `gi_world_trace_batch` 测试入口；
     - Gen 1 粗租约按相机 `±42 m` 空间裁剪 + 增量构图（Warehouse GI 从 `65–95 s → <= 8 s`）；`GiRenderer.active` 门控等待初始流式就绪并接入 `16–32` 帧平滑 Crossfade（彻底消灭单帧骤暗硬跳！）；
     - 细化近场 SurfaceCache + 正背面/遮蔽哈希防薄墙串扰；扩大精细 SDF 距离并缩减粗 SDF `hitEps` 膨胀恢复 Sponza 拱廊暖反弹；修正 Geomerics SH-L1 `+16.7%` 增益。
  2. **M11 SSSR 连续性与零空转**：
     - 填平 `r ∈ [0.16, 0.50]` 回退死区并统一室内 Specular IBL/GI 交接；`trace_count == 0` 时真正 Indirect 零开销跳过（终结 Sponza 白烧 `0.315 ms`）；缩小 MirrorSDF 起点外推（`0.13 m → 0.02–0.05 m`）并移除逃逸天光重复乘 `sky_vis`；修复 `work_args` 偏移 44 违例与 `EcpAuditReadback` 完整镜面 AOV 语义。
- **阶段硬退出门禁**：
  - **全库 49 / 49 计算着色器 RGA `gfx1100` `SCRATCH = 0 B, VGPR <= 96, SGPR <= 104, 0 便携告警, 0 审计遮蔽`**；
  - `gi-lab` 5 机位 `indirect_diffuse` `HDR-FLIP <= 0.18`、`thinwall` 暗室漏光 **`<= 1.25×`**；Sponza `GI/world birth` p99 **`<= 0.40 ms`**、拱廊曝光不撞 `-11`；Warehouse GI `<= 8 s` 就绪；
  - `gi-lab/specular` 5 档金属球 `Combined` 能量比全部平滑 **`∈ [0.85, 1.15]`**；Sponza 无命中时 SSSR `< 0.04 ms`；Bistro 雨天 SSSR `<= 0.60 ms`。

### Phase W5（L7 时域重建 TSR/TAA、透明与大气收官）
- **改造范围**：M12
- **P0/P1 核心动作**：
  1. **光泽反射抗拖影与真去遮挡**：将 `temporal_response` 写出后移至 SSSR 之后，注入 SSSR Reactive Mask + 扩展虚拟反射视差重投影至 `r <= 0.40`；放开 `any_instance_match == false` 真去遮挡硬重置；清理 1,600 B 死 LDS `tile_facts[100]` 并优化 1.0× TAA 至 `<= 0.28 ms`。
  2. **大气与透明零缺陷**：`authored` 模式自动屏蔽 Hillaire 空气透视恢复 `Sky-Only Early-Z`（省 16.6 MiB 拷贝）；补齐透明 1.0× 抖动深度对齐、局部光阴影、跨物体排序与 `KHR_materials_transmission` 粗糙折射。
- **阶段硬退出门禁（最终 AAA 综合大考）**：
  - **全 3 实景 × 4 轨迹 12 组 CUDA ColorVideoVDP**：`static_lock JOD >= 9.0`，运动轨迹 **`JOD >= 7.5`**，光泽地板 Motion-Warp P95 **`<= 10/255`**，零单帧跳变；
  - 3 大综合实景稳态 GTX 1650 Ti 帧耗全部压入 **`<= 6.0 ms`（960×540）**，SM 吞吐与 GPU 活跃率翻倍提升，向原生 1080p/1440p 60–120 FPS AAA 级画质全面看齐！

---

## 5. 全套归档目录索引

- **Markdown 报告（入 git）**：`docs/audits/baseline-2026-12/`（`README.md` + `00-总账` + `01-M01` ～ `12-M12` 共 14 份文档）
- **原始二进制证据（`.gitignore` 忽略，本地持久留档）**：
  - Batch 1（冷启动、VRAM 浸泡、3 实景 Nsight 93-PMU `.ngfx-gputrace`、49-shader RGA ISA、HZB A/B）：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/`
  - Batch 2（Stage 0 白炉 EXR、`gi-lab` 5 机位 Cycles 96 spp 14-Part EXR + `direct-only` + 消融 + 3 实景 12 机位 EXR + Sponza 曝光曲线）：`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/`
  - Batch 3（5 档粗糙度曲线、Warehouse 95s GI 与 TAA ON/OFF、Sponza GI/SSSR A/B、Bistro 雨天 SSSR A/B、3 实景 × 4 轨迹 12 组 CUDA ColorVideoVDP + Motion-Warp + 1:1 显微镜、去遮蔽 RGA ISA）：`.local/validation/deep-audit-2026-12/raw/batch3-m10-m12/`
