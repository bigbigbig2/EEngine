---
id: design/eengine-render-architecture-overhaul-2026-12
state: current
verifies:
  files:
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/surface/NativeExecutionBins.ts
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
---

# 引擎全局性能与画质架构升级设计（P0 / P1 / P2）

[执行工作线](../workstreams/render-architecture-overhaul.md) · [日志](../workstreams/render-architecture-overhaul-log.md) · [Native Shading 不变量](../architecture/native-shading.md) · [WebGPU 能力合同](../WEBGPU.md) · [验证入口](../VALIDATION.md)

---

## 1. 产品目标与全局基线边界

### 1.1 问题定义（NVIDIA Turing · 1080p / 720p 多场景剖析）

基于 `simready-warehouse`（55M 实例三角面 · 14 路大面积面光 · GI + SSSR + XeGTAO + OIT）、`bistro-texture-compression`（室外街景 + VT）与 `sponza` 的实机 GPU 剖析，原管线存在 6 道架构瓶颈：

1. **像素带宽与线性缓冲税**：Pass 1 产出 `48 B/px` 线性 `storage buffer`（1080p 占 99.5 MB，无硬件 2D 空间局部性与 DCC 压缩），Pass 2B 再写出 `32 B/px` 线性 `reflectionReceivers`（66.4 MB），叠加每帧清零与重复读写，单像素 DRAM 吞吐突破 180–250 B/px。
2. **8×8 稀疏 Tile 空转**：`NativeExecutionBins` 按 8×8 Tile 分发，在细碎多材质区域（货架/托盘/桁架）单 Bin 平均有效通道率不足 25%，导致 `NativeSurface` 在 1080p@1.00× 耗时达 8–9 ms。
3. **SSSR 全屏空跑与双层冗余缓冲**：`SssrRuntime` 在 1080p 仅 10%–25% 像素满足低粗糙度要求，却仍为 100% 像素维护 66.4 MB 独立 `reflectionReceivers` 并在 `prepare`/`composite` 中扫描大量非反射像素。
4. **局部光与阴影吞吐**：3D 聚类阈值偏高、LTC 查表与局部 VSM 采样走软件插值/比较（P0 已完成初步硬件化与 6.1× 建集群提速；大面积面光仍需配合紧凑 G-Buffer 进一步压低 Pass 2A 带宽）。
5. **实例记录肥大与微三角光栅效率**：`EEngineFrameInstanceRecord` 单条 336 B 在每帧视锥遍历与打包中浪费大量 DRAM 带宽；亚像素级微三角经硬件光栅形成 2×2 Quad Overdraw 税。
6. **时序抗锯齿与接触阴影伪影**：`NativeTaa` 抖动未先消除、稳态 GI 污染 `reactive_mask`、Data VT 负偏置与随机 Mip 抖动，以及大面积 `RectAreaLight` 误走针孔 BendSSS 导致黑带（P0 已根治）。

### 1.2 已批准的架构演进决策

1. **放宽“零 G-Buffer”约束，采用受控 24 B/px 2D 纹理紧凑 G-Buffer**：以 `3 × rgba16uint`（或 `rgba8unorm + rg16snorm/rgba16uint` 组合，精准控制存储纹理数 `<= 4`）2D 纹理替换 48 B 线性 `deferredSurface`，同时**删除 66.4 MB 独立 SSSR `reflectionReceivers` 缓冲**，由 SSSR 直接从紧凑 G-Buffer + `scene_depth` + `hdr` 消费法线、粗糙度、F0 与反射权重。
2. **Pass 1 1D 像素压紧 + Tile-List SSSR**：在 `NativeExecutionBins` 增加 1D 有效像素压紧（仅发射有效像素，消除 8×8 Tile 空转）；SSSR 改为 Tile-List 稀疏派发并复用紧凑 G-Buffer。
3. **实例记录热/冷分离 + 主视图 2-Pass Compute 软光栅（P2）**：将 336 B 实例拆分至 128 B 热记录（包围盒 + 仿射 + 标志）+ 208 B 冷记录（历史矩阵/法线矩阵/元数据），并基于 Core 32-bit 原子实现主视图微三角 2-Pass Compute 软件光栅（严格遵守 WebGPU 2026 Desktop 能力合同，不依赖 64-bit 原子）。

### 1.3 硬不变量

- 维持 Full-rate native、`VisibilityKey + Depth` 主路径、GPU-Driven 单帧零回读与零功能私有 submit。
- 严格满足 WebGPU Core 上限：`maxStorageTexturesPerShaderStage <= 4`、`maxSampledTexturesPerShaderStage <= 16`、`maxStorageBuffersPerShaderStage <= 16`（桌面）/ `<= 8`（基线）。
- 每次架构切换原子删除旧缓冲/旧路径，不保留 A/B bridge 或兼容 fallback。

---

## 2. 三阶段架构模块划分

### 阶段一（P0 · 已完成）：画质稳固 + 零风险快赢

- 根治 `NativeTaa` 静态抖动、GI `reactive_mask` 污染、Data VT `mipBias` 与 Specular AA。
- 拆分 Pass 1 干燥/非植被死代码 PSO；排除 `RectAreaLight` 针孔 BendSSS。
- 8-bit 帧标签消除 99.5 MB `deferredSurface` 逐帧清零，Pass 2B 4 B flags 写回消除 66.4 MB `reflectionReceivers` 清零；补齐 Scope 348/349。
- 强制 `>2` 光源走 3D 聚类、消除 `LocalLightWorkGenerator` 1100 万次 L2 原子读、升级 16 KiB `32×32×2 rgba16float` 硬件纹理 LTC LUT 与硬件 `textureSampleCompareLevel` Local VSM。

### 阶段二（P1）：带宽腰斩与稀疏化重构

#### 模块 P1-M1：24 B/px 2D 纹理紧凑 G-Buffer + 消除 SSSR 冗余缓冲

- **目标布局（严守 Pass 1 存储纹理总数 `<= 4`）**：
  - 核查 Pass 1 Group 0 存储纹理预算：当前 Pass 1 写 `seed(6)`、`identity(9)`（2 张，Pass 1 延迟模式**不写** `reactive(8)` 和 `hdr(7)`，因 Pass 2B 才写 `hdr` 与 `reactive`！）。
  - 注意：`reactive(8)` 在 Pass 1 延迟模式下可移除绑定（Pass 1 从不向 `reactive` 写入，Pass 2B 独占写入），因此 Pass 1 拥有 `4 - 2 = 2` 张剩余存储纹理槽位，或用 **1 张 `texture_storage_2d_array`（或 2 张 `rgba32uint` = 32 B / 1 张 `rgba32uint` + 1 张 `rgba16float` = 24 B）**！
  - **最优 24 B/px 2D 纹理双平面设计（刚好 2 张存储纹理，Pass 1 总存储纹理 = `2 (seed+identity) + 2 (gbuf0+gbuf1) = 4 <= 4` Core 硬顶！）**：
    - **`gbuf0`（`rgba32uint`, 16 B/px）**：
      - `x`: `pack4x8unorm(diffuse_albedo_srgb_or_mapped.rgb, roughness)` 或 `pack2x16float`？需保留 HDR 反射率/光泽度精度：
        - 方案对比：漫反射率 `diffuse ∈ [0, 1]`（实际物理反照率 `<= 1`，超 1 极罕见可用 `rgba8unorm` 或 `r11g11b10` / `pack4x8unorm` + `metallic/F0` 编码），或 `pack2x16float`：
        - 精确无损物理分布（24 B = `6 × u32` = `gbuf0: rgba32uint (16 B)` + `gbuf1: rg32uint (8 B)` 或 `rgba16uint (8 B)`，**WebGPU Core 均支持 `rgba32uint` 和 `rgba16uint` / `rgba16float` 作为 `write-only` storage texture！**）：
          - **`gbuf0` (`rgba32uint`, 16 B/px)**：
            - `x`: `pack4x8unorm(diffuse.rgb, occlusion)`（sRGB-encoded `sqrt(diffuse)` 保留暗部 10-bit 等效精度，0 颜色条带！）
            - `y`: `pack4x8unorm(specularF0.rgb, roughness)`（`sqrt(specularF0)` 保留 `0.04` 电介质 F0 精确分辨率！）
            - `z`: `pack2x16snorm(oct(mapped_normal))`（16-bit×2 全精度法线）
            - `w`: `pack2x16snorm(oct(geometry_normal))`（16-bit×2 几何法线，或若 `mapped == geom` 时可复用；保留独立几何法线保证 GI/VSM 法线偏置零自阴影！）
          - **`gbuf1` (`rgba16float` 或 `rgba16uint`, 8 B/px)**：
            - `x, y, z`: `emissive + local_direct`（`f16 × 3` HDR 辐射度，Pass 2A 读后直接就地写回或写入累加纹理——注意 Pass 2A 需读写辐射度！若 `gbuf1` 为 `rgba16float`，Pass 1 写 `emissive`，Pass 2A 采样 `gbuf0` + `gbuf1` 后输出 `local_direct` 到 `hdr` 或 `gbuf1_lit`！Wait：如果 Pass 2A 直接将 `emissive + local_direct` 写入 `hdr`（`rgba16float`），Pass 2B 只需要 `textureLoad(hdr)` + 加上 Sun/GI/IBL 再写回？不行，WebGPU 不支持同纹理读写；所以 Pass 2A 写一张轻量 8 B `rgba16float` `direct_accum`（或 `gbuf1` 用 `rgba16uint` 存 `coat/translucency/flags/frame_tag`，而 `emissive` 在 Pass 1 写进 `direct_accum` 的替代——具体布局在 P1-M1 实施前按所有消费者字段精确核算！）。
  - **SSSR 消费统一化**：评估删除 66.4 MB `reflectionReceivers` 后，将 SSSR 所需的 4 字段（`normal/roughness`, `coatNormal/coatRoughness`, `response`, `baseline+flags`）改为按需从 G-Buffer 重建或极简 8 B 响应纹理，消除 66.4 MB 线性大缓冲与全屏写带宽。
- **退出条件**：`NativeSurface` 1080p 显存与 Pass 1 / Pass 2A / Pass 2B 带宽下降，Warehouse 1080p 稳态耗时明显缩短，SSSR + GI + Clearcoat + Foliage + LocalVSM + Weather 全 Oracle 无画质退化。

#### 模块 P1-M2：Pass 1 1D 像素压紧 + Tile-List 稀疏 SSSR

- `NativeExecutionBins` 输出每 Bin 的 1D 有效像素列表（每像素 `u32` 打包 `(x | y<<16)`），Pass 1 以 `64` 线程全满负荷消费，彻底消除 8×8 Tile 空转。
- `SssrRuntime` 用 8×8 Tile 需求列表驱动 `prepare`/`intersect`/`denoise`/`composite`，非反射像素 0 调度。
- **退出条件**：Warehouse 1080p `NativeSurface` 下降 `>= 25%`、`SssrRuntime` 下降 `>= 30%`，Bistro/Sponza 零回归。

#### 模块 P1-M3：共享 VT 页表缓存 + Separate Translucency

- Pass 1 同材质 8×8/64-lane 内合并重复 VT 页表查询；OIT 透明物体接入半分辨率/条件跳过路径（无透明像素帧 0 开销）。

### 阶段三（P2）：几何管线与微三角革命

#### 模块 P2-M1：`EEngineFrameInstanceRecord` 128 B 热 / 208 B 冷拆分

- 遍历与打包热循环仅读 128 B 热结构（缓存行命中率提升 2.6×），降低 `Geometry/first traversal` 与 `Geometry/packet arguments` 耗时。

#### 模块 P2-M2：主视图 2-Pass Compute 微三角软件光栅（Core 32-bit 原子）

- 严格遵循 WebGPU Core 32-bit 原子约束（Pass 1 `atomicMax(u32)` 深度写 + Pass 2 深度相等写 `VisibilityKey`），接管屏幕投影 `< 32 px` 的高密微三角簇，消除 2×2 Quad Overdraw 税。

---

## 3. 验证策略

- 每模块闭合按 [VALIDATION.md](../VALIDATION.md) 执行：`build:test` + 点名 Node 单元/契约测试 + 对应真机 WebGPU Oracle（严格串行）+ `warehouse` / `bistro` / `sponza` 1080p 真机计时与截图比对。
- 实测证据落盘 `.local/validation/`，关键结论追加至工作线日志。
