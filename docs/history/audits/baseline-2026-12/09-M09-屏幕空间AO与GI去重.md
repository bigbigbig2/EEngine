---
id: audits/baseline-2026-12/m09
state: history
---
# 09-M09：屏幕空间 ContactAO 与 GI 遮蔽去重深度体检报告

> **层级**：L4（微尺度接触遮蔽） · **综合评级**：**`FAIL`**（`gi-lab` 全 5 机位对标 Blender 5.3 1.2 m 物理真值 `ContactAO_1m2` 全线偏弱 **`+7.3%..+22.2%`**，`LDR-FLIP = 0.132..0.259`；开关 AO 隔离消融显示 Cornell 全帧能量仅变 `-2.12%`，肉眼几乎无接触感，同时却因 `THIN_OCCLUDER_COMPENSATION = 0` 在方块/立柱轮廓周围打出刺眼前景光晕；更查出 **`giEffectiveAoRadiusMeters` 在 GI 开启时暗中把半径从 `1.0 m` 砍到 `0.35 m`（缩水 `3.43×`）**；零时域历史导致半分辨率运动沸腾；`deferred_env_gi_dir_ao` 达 `97 VGPR`）
> **数据来源**：
> - `gi-lab` 5 机位 1:1 `ContactAO_1m2`（1.2 m 物理 AO Shader AOV）对照 + `ao_cornell` ON/OFF 隔离消融与 1:1 显微镜（`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/`）
> - 3 实景 12 机位 `ao` AOV + Warehouse 12 帧慢移 AO 稳定性 + Sponza `?ao=1` vs `?ao=0` A/B（`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/batch2-packet.json`）
> - `GlobalIlluminationSettings.ts`、`RendererCore.ts`、`contact_ao.ts`、`ContactAoPass.ts`、`opaque_deferred_lighting.ts` 源码逐行取证

---

## 1. 模块范围、三支柱标准与评级摘要

| 评估维度 | AAA 硬门禁标准 | 本次实测结果 | 评级 |
| :--- | :--- | :--- | :---: |
| **物理接触遮蔽保真度（对标 1.2 m Cycles `ContactAO_1m2`）** | `gi-lab` 5 机位 `LDR-FLIP < 0.08`，能量比 `∈ [0.95, 1.05]`，墙角/物体接地无漏白、无前景光晕 | **5/5 机位全线 `FAIL`**：`cornell +10.4% (FLIP 0.191)`、`alcove +7.3% (0.132)`、`specular +15.0% (0.228)`、`pillars +10.4% (0.187)`、**`thinwall +22.2% (0.259)`**；1:1 显微镜证实 EEngine ContactAO 呈**大面积惨白发空 + 半分辨率阶梯锯齿 + 轮廓前景亮边光晕** | **`FAIL`** |
| **AO ON/OFF 隔离消融与 GI 耦合干净度** | 开 AO 应在接触缝隙稳定压暗，不得反常增亮像素，不得与 GI 双扣暗或相互打架 | `ao_cornell` 消融仅压暗 `-2.12%`（几乎失效），却**反常令 `11.25%` 像素变亮 `>1%`**；且 **Sponza `?ao=1` vs `?ao=0` 暴露冷启动帧序竞态**（`frame=83` 时 `ao` AOV 全黑 `0.000`，`arcade` 在 `frame=192` GI 未就绪时 `0.02295` vs `frame=419` GI 就绪后塌暗至 `0.00015`） | **`FAIL`** |
| **运动时域稳定性与细几何表现** | 慢移/TAA 抖动下细结构（货架钢梁）无 60 Hz 闪烁，无 1.0 白边跳变 | **零时域历史缓冲 + 冻结的 `noiseIndex = 0` Hilbert LUT**；Warehouse 12 帧慢移下全图均值在 `0.9168 → 0.9130` 波动且 Pass 2B 上采样在 4 邻域半分辨率失配时**硬返回 `1.0`**，在细货架边制造闪烁白边 | **`FAIL`** |
| **GPU 耗时与着色器 ISA** | `ContactAO <= 0.20 ms`（半分辨率），消费者 `VGPR <= 96` | ContactAO 本体耗时优秀（Warehouse `0.090 ms` / Sponza `0.199 ms` / Bistro `0.177 ms`，PASS）；但消费者 **`deferred_env_gi_dir_ao` 撞上 `VGPR = 97` (`WARN`)** | **`WARN`** |

---

## 2. 实测数据总表

### 2.1 `gi-lab` 5 机位 ContactAO vs Blender 5.3 Cycles `ContactAO_1m2`（1.2 m 物理真值）

| `gi-lab` 机位 | EEngine AO 均值 | Cycles `ContactAO_1m2` 均值 | 相对偏亮（遮蔽不足） | `LDR-FLIP` 均值 | `LDR-FLIP` P95 | 判定（`< 0.08`） |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `cornell` | `0.9603` | `0.8696` | **`+10.4%`** | **`0.1908`** | `0.5265` | **`FAIL`** |
| `alcove` | `0.9733` | `0.9069` | **`+7.3%`** | **`0.1320`** | `0.5001` | **`FAIL`** |
| `specular` | `0.9321` | `0.8103` | **`+15.0%`** | **`0.2278`** | `0.6073` | **`FAIL`** |
| `pillars` | `0.9555` | `0.8653` | **`+10.4%`** | **`0.1867`** | `0.5486` | **`FAIL`** |
| `thinwall` | `0.9490` | `0.7767` | **`+22.2%`** | **`0.2594`** | `0.6724` | **`FAIL`** |

### 2.2 隔离消融与三大实景运行态实测

| 测试项目 | 实测关键指标 | 备注 / 异常揭示 |
| :--- | :--- | :--- |
| **`gi-lab/cornell` AO ON vs OFF 消融** | `onMean = 0.07867` vs `offMean = 0.08037`（**仅 `-2.12%`**），`69.53%` 变暗、**`11.25%` 像素反常变亮 `>1%`**，`rank1` 方块轮廓光晕峰值 `0.2469` | 肉眼几乎看不出接触暗角，反倒在轮廓边缘打出清晰亮边光晕 |
| **`simready-warehouse` 5 机位 AO + 12 帧慢移** | 5 机位均值 `0.815–0.920`（最小钳制 `0.1754`）；配置 `radius=1.2m, strength=0.85, power=1.45`；12 帧慢移均值 `0.9168 → 0.9130` (`Δ=0.0038`)；GPU **`0.090 ms`** | 因 `min = 0.1754` 偏高 + 半径被 GI 暗砍，货架与托盘接地感偏飘 |
| **`sponza` 3 机位 AO + `?ao=1/0` A/B** | 稳态 3 机位均值 `0.880 / 0.914 / 0.931`（最小 `0.030`）；GPU **`0.199 ms`**；`?ao=1` 在 `frame=83` (`atrium`) 时 `ao` AOV 竟为 **`0.0000`**（未热身完成） | 暴露出低帧数（`< 100` 帧）冷启动截帧时 AO/GI 管线尚未进入稳态的时序漏洞 |
| **`bistro` 4 机位 AO** | `front (f=135)` & `vespa-close (f=420)` `ao = 0.0000`；`puddle-low (f=553) = 0.8665`, `alley-depth (f=784) = 0.8801`；GPU **`0.177 ms`** | 同样印证 Bistro 渐进流式阶段早期 `ao` 调试通道/目标尚未有效产出 |

---

## 3. 1:1 像素级视觉与显微镜证据

已直接目视核查两张 1:1 `256×256` 显微镜图：
1. **`cornell/compare/microscopes/ambient_occlusion_rank1_x420_y242.png`**（`FLIP mean = 0.249, peak = (467, 398)`）：
   - **左图（Cycles `ContactAO_1m2`）**：球体下半球、方体四边接地缝隙、底座与立柱背后均呈现柔和、饱满、尺度准确的物理渐变遮蔽；
   - **中图（EEngine ContactAO）**：整块画面几乎洗成纯白（均值 `0.960`），仅在紧贴地面的 3–5 像素处留下一条**块状半分辨率锯齿黑边**，球体下半球遮蔽几乎消失！
2. **`ablations/ao_cornell/ablation_microscopes/ablation_ao_cornell_rank1_x361_y227.png`**（`OFF vs ON`, `mean = 0.006, peak = (514, 330)`）：
   - **左图（OFF）与中图（ON）**肉眼几乎完全一致（验证了 `-2.12%` 几近失效）；
   - **右图（差分热力图）**触目惊心：在方体与后方立柱交界的**轮廓边缘出现极亮的黄色前景光晕带（`peak = (514, 330)`）**，且球体表面出现**波浪状半分辨率深度金字塔阶梯伪影**！

---

## 4. 源码逐行根因剖析

### 根因 M09-R1（P0）：`giEffectiveAoRadiusMeters` 在开启 GI 时暗中把 AO 半径腰斩 `3.43×`（`1.0 m → 0.35 m`）！
- **源码位置**：`engine/src/renderer/RendererCore.ts:5098-5107` → `engine/src/gi/GlobalIlluminationSettings.ts:35, 82-98`
- **铁证链路**：
  - 表面上场景配置了 `aoSettings.radiusMeters = 1.0 m`（或 `1.2 m`），但只要 GI 开启，`RendererCore` 就会调用 `giEffectiveAoRadiusMeters` **秘密将有效半径强行压缩到 `0.35 m` 级**（最终在 `contact_ao.ts` 内有效半径缩至 `0.51 m`，而线性衰减从 **19.6 cm** 就已开始迅速归零！）。
  - 相比 1.2 m 物理接触尺度缩小了 **`3.43×`**，直接造成所有中近距缝隙（球底、方体侧墙、货架横梁、薄墙转角）遮蔽全线洗白（`+7.3%..+22.2%` 偏亮）——同时这也是用户体感 **“物体发飘、缺乏落地接触感（S1/S3）”** 的核心物理根因！

### 根因 M09-R2（P0）：`THIN_OCCLUDER_COMPENSATION = 0` + `d_mid` 深度扁平化 + 13-tap 5×5 半分辨率双边模糊
- **源码位置**：`engine/src/shaders/contact_ao.ts:137-156, 293-296, 421-466`
- **四重叠伤**：
  1. **前景光晕元凶**：`THIN_OCCLUDER_COMPENSATION` 硬编码为 `0`（未使用薄遮挡体厚度衰减 Uniform），当前景方体/立柱遮挡远背景墙面时，射线误将远处背景当作紧贴遮挡体或产生深度跳变误判，在轮廓外圈打出亮黄光晕（显微镜铁证 `peak = (514, 330)`）；
  2. **极粗采样预算**：半分辨率仅跑 `2 slices × 3 steps` + `small_r_boost (+0.20)` 与线性余弦衰减（而非 XeGTAO 完整物理积分 `cos` 扇区权重）；
  3. **`d_mid` 平均深度扁平化**：采样 `UnifiedDepthPyramid` 的平均深度 `d_mid` 而非保守最前/最深边界，把锐利的地平线角度抹平，进一步削弱真实缝隙深度；
  4. **超大跨度模糊稀释缝隙**：后置 `13-tap 5×5` 半分辨率 LDS 双边滤波在全分辨率上相当于 **`10×10` 像素跨度**，直接把原本仅存的狭窄接触黑缝冲淡洗平！

### 根因 M09-R3（P1）：零时域历史缓冲 + 冻结噪声 + 上采样硬退回 `1.0` 制造运动白边闪烁
- **源码位置**：`engine/src/passes/ContactAoPass.ts:55, 205`、`engine/src/shaders/opaque_deferred_lighting.ts:256-274`
- **机理**：
  - `ContactAoPass` 没有任何时域历史缓冲，且 Hilbert 蓝噪声索引被锁死在 `noiseIndex = 0`；
  - 当相机慢移或开启 TAA 亚像素抖动时，半分辨率左上角像素选择会不断从 1–2 px 宽的细货架钢梁上滑落；
  - 更致命的是，Pass 2B 的双边上采样（`opaque_deferred_lighting.ts:256-274`）在周围 4 个半分辨率采样点均因深度/法线不匹配而权值为 `0` 时，**硬返回 `1.0`（完全无遮蔽）**——于是细结构边缘随镜头移动反复在暗遮蔽与 `1.0` 纯白之间剧烈跳变！

### 根因 M09-R4（P1）：AO × GI 耦合数学失准与 `deferred_env_gi_dir_ao` `97 VGPR` 瓶颈
- **源码位置**：`engine/src/shaders/opaque_deferred_lighting.ts:3588, 3635`
- **细节缺陷**：
  1. `gi_diffuse` 对材质自带 AO（`mat_occ`）采用直接线性相乘（缺少 Jimenez 多重反弹色彩恢复 `MultiBounceAO`），同时又叠加 `gi_contact` 多反弹（`contactOcclusion = 0.75/0.85`），在有贴图 AO 的资产（Warehouse/Bistro）上出现材质 AO 与屏幕 AO 物理尺度不统一；
  2. GI 天空镜面遮蔽（`lines 3588, 3635`）把**感知粗糙度 `r`** 而非物理 **`α = r²`** 传入 `exp2(-16*r - 1)`，导致中低粗糙度金属/环氧地板的镜面遮蔽曲线扭曲；
  3. **`deferred_env_gi_dir_ao` 达 `VGPR = 97`**（越过 96 线）：`deferred_env_ao_directional` 一次解包全部 4 个邻域采样（`24 VGPR`）、跨全 3 个着色阶段保活 `bent_normal`、并**内联调用了两次**昂贵的 `eengine_specular_ao_cones`（含 `3× acos + sqrt + exp2`）。

---

## 5. 重构优先级与硬退出门禁

| 优先级 | 缺陷编号 | 改造方案概要 | 量化退出门禁 |
| :---: | :---: | :--- | :--- |
| **P0** | M09-R1 | **停止暗砍 AO 半径**：废除 `giEffectiveAoRadiusMeters` 把 `1.0 m` 砍到 `0.35 m` 的粗暴缩放；改为由 GI 探针最小间距精确定义短距接触半径（`0.6–0.9 m`）并显式透出实际生效半径，保证近距接触缝隙由 ContactAO 完整承接、中远距由 GI 承接，无缝衔接 | `gi-lab` 5/5 机位 ContactAO 对标 `ContactAO_1m2`：`LDR-FLIP <= 0.08`，均值能量比 **`∈ [0.95, 1.05]`**（消除 `+10%..+22%` 洗白） |
| **P0** | M09-R2 | 启用真实 `THIN_OCCLUDER_COMPENSATION` 厚度衰减消除前景轮廓光晕；升级采样质量至 `3 slices × 4 steps`（带时空旋转蓝噪声）并收窄双边滤波核至 `3×3` 半分辨率（`6×6` 全分辨率）以保住锐利接触缝隙 | `ao_cornell` 消融轮廓前景光晕消除，反常增亮像素 `< 1%`，`ContactAO` 总耗时 `<= 0.25 ms` |
| **P1** | M09-R3 | 为 ContactAO 接入轻量级时空复用（随帧旋转 Hilbert 索引 + 4 帧历史钳制）；修复 Pass 2B 上采样失配回退——改为取深度最接近单点而非硬返回 `1.0` | Warehouse 12 帧慢移细货架无白边跳变，时域方差下降 `>= 70%` |
| **P1** | M09-R4 | 修正 GI 镜面遮蔽公式传入 `r²`；对 `mat_occ` 接入 Jimenez MultiBounce；重构 `deferred_env_gi_dir_ao` 消除 `eengine_specular_ao_cones` 双重内联并压缩 `bent_normal` 生命周期 | `deferred_env_gi_dir_ao` RGA `gfx1100` **`VGPR <= 80, SCRATCH = 0 B`** |

---

## 6. 证据索引

- `gi-lab` 5 机位 `ContactAO_1m2` 对照、消融与 3 实景数据：`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/batch2-packet.json`
- 1:1 显微镜铁证：
  - `.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/stage2-gi-lab/cornell/compare/microscopes/ambient_occlusion_rank1_x420_y242.png`
  - `.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/stage2-gi-lab/ablations/ao_cornell/ablation_microscopes/ablation_ao_cornell_rank1_x361_y227.png`
- 关键源码：`engine/src/renderer/RendererCore.ts:5098-5107`、`engine/src/gi/GlobalIlluminationSettings.ts:35,82-98`、`engine/src/shaders/contact_ao.ts:137-156,293-296,421-466`、`engine/src/passes/ContactAoPass.ts:55,205`、`engine/src/shaders/opaque_deferred_lighting.ts:256-274,3588,3635`
