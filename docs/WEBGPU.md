---
id: webgpu
state: current
verifies:
  - docs/specs/README.md
  - docs/porting/README.md
---
# EEngine WebGPU 2026 能力合同

状态：目标平台规范。审查快照：2026-12-07（核对 W3C GPUWeb/WGSL Editor's Drafts、Chrome 140–157 Dawn 发布说明、Chrome Platform Status 与 Safari 26 / Firefox 141–147 实况）。

本页定义 EEngine 对 WebGPU/WGSL 的唯一能力口径。API 与 Shader 语义以 [GPUWeb WebGPU Editor's Draft](https://gpuweb.github.io/gpuweb/) 和 [WGSL Editor's Draft](https://gpuweb.github.io/gpuweb/wgsl/) 为准；[MDN `GPUSupportedFeatures`](https://developer.mozilla.org/en-US/docs/Web/API/GPUSupportedFeatures)、[MDN texture format tiers](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/createTexture) 与 [MDN transient attachment](https://developer.mozilla.org/en-US/docs/Web/API/GPUTexture/usage) 只用于浏览器暴露方式和兼容性核对。GPUWeb proposal 索引中的 merged 只表示提案已合入规范，不能替代规范正文或目标浏览器实测。

## 产品能力线

EEngine 的主要产品能力线是 **WebGPU 2026 Desktop**，替代过去含义不清的“WebGPU baseline”或“High-2026”：

- 请求并验证 core adapter；`adapter.features` 必须包含 `core-features-and-limits`，不把 compatibility mode 当作目标性能平台。
- 以一条 Renderer、同一 FrameProducts、同一 GPU queue/asset ABI 承载能力 specialization；不存在 Core/Portable 两套主管线。
- 先读取 `adapter.features`、`adapter.limits`、`adapter.info` 与 `navigator.gpu.wgslLanguageFeatures`，只把当前配置和已创建 owner 真正会使用的可选能力放入 `requiredFeatures` / `requiredLimits`。WebGPU 2026 的 subgroup 支持范围从 `adapter.info.subgroupMinSize..subgroupMaxSize` 读取，不从 `GPUSupportedLimits` 猜测。
- `device.features` 是实际启用集合；Shader、pipeline、asset variant、FrameGraph cache key 和 benchmark provenance 必须使用这一集合，而不能根据浏览器版本或 GPU 型号猜测。
- 可选能力缺失时只能走同一逻辑合同的正确 specialization，或在创建任何依赖资源前明确拒绝初始化；不得静默编译错误 Shader、改变 ABI 语义或回退为 CPU 最终可见列表。
- **跨浏览器分层现实（2026-12）**：Chrome / Edge（Dawn 142–157）领先落地大部分可选扩展；Safari 26（Metal 3.2）与 Firefox（Win 141+ / Mac 145–147+）已默认开启 WebGPU Core 但部分高端扩展节奏滞后。所有高端扩展必须具备等价 Core specialization。

`requestAdapter({ featureLevel: "core", powerPreference: "high-performance" })` 是目标表达；为兼容尚未暴露 `featureLevel` 的浏览器，最终仍以 `core-features-and-limits` 的实际探测结果为准。

## 生产能力集合

下表是能力策略，不表示当前代码已全部落地。当前实现以源码中的能力协商与实际验证记录为准。

| 能力 | 2026-12 规范与浏览器状态 | WebGPU 2026 Desktop 策略 | EEngine 用途 | 无能力时的合同 |
| --- | --- | --- | --- | --- |
| `core-features-and-limits` | Core 标准（Chrome / Safari 26 / Firefox 141+） | 必需 | core WebGPU limits/validation 和现代图形 API 能力线 | 初始化失败；不降为 compatibility profile |
| `indirect-first-instance` | Core 扩展 | 主路径需要时必需 | GPU work slot/range 到 indirect draw 的稳定映射 | 使用不依赖非零 `firstInstance` 的等价 mapping |
| `subgroups` | 稳定（Chrome 134+；`subgroup_id` 144、`subgroup_uniformity` 145） | 几何/压缩/分箱优先启用 | queue compact、classification、prefix scan/reduction、histogram（替代 12-barrier Hillis-Steele） | 明确初始化失败或仅在声明支持的 consumer 退化至 workgroup 扫描；不得假设固定 subgroup size |
| `subgroup-size-control` | 稳定（Chrome 151–152） | 仅固定宽度算法有证据时启用 | 指定 `@subgroup_size`（隐式启用 `subgroups`） | 不固定宽度的 subgroup 或 workgroup specialization |
| `primitive-index` | 稳定（Chrome 142+） | 硬件光栅与 Visibility 主路径优先启用 | fragment 阶段直接读 `@builtin(primitive_index)`，消除 Provoking-Vertex 拓扑顶点别名膨胀 | 保持 meshlet work + local triangle 的等价 identity mapping |
| `atomic-vec2u-min-max` | **已合入 W3C 规范（PR `#5610`）**；Chrome 155 Dev Trial / **Chrome 157 Stable**（D3D12 SM6.6 / Vulkan 1.2 / Metal 2.4+） | 微三角软件光栅优先启用（WGSL `enable atomic_vec2u_min_max;`） | 主视图微三角 Compute 软光栅 **单趟 64-bit `atomicMax(vec2u(vis_key, depth))`**，将软光栅成本减半 | 2-Pass Core 32-bit `atomicMax(depth_u32)` + 深度匹配写 `vis_key` 等价 specialization |
| `shader-f16` | 稳定 | 精度审计通过后优先启用 | 非 identity、非 depth、非 history-critical 的局部算术与寄存器瘦身 | f32 specialization |
| `texture-formats-tier1` | 稳定（Chrome 142+，桌面 ~80%+） | 目标 G-Buffer / SDF / HZB 格式需要时启用 | 扩展 `r16unorm`/`rg16unorm`/`rgba16unorm`、`r16snorm`/`rg16snorm`/`rgba16snorm` 渲染附件与存储格式；隐式包含 `rg11b10ufloat-renderable` | 选择 core-compatible 格式，或在无等价格式时拒绝配置 |
| `texture-formats-tier2` | 稳定（Chrome 142+） | HDR 就地合成与紧凑读写存储纹理优先启用（隐式包含 Tier 1） | 解锁 `rgba16float`、`r16float`、`rgba8unorm`、`rgba16uint`、`rgba32uint` 等 **`read-write` storage texture**（配合 WGSL `readonly_and_readwrite_storage_textures`），直接就地读写活跃像素、消除全屏 33 MB 级 HDR 复制 | 显式单写目标或折叠进单一 Deferred Resolve Pass，保持结果等价 |
| `texture-compression-bc` / `etc2` / `astc` | 稳定 | 选择 adapter 支持且资产实际存在的一族 | 直接上传和采样 Cooked GPU-compressed texture | 选择另一兼容压缩 variant 或显式 uncompressed variant |
| `texture-compression-unaligned` | 稳定（Chrome 155–156） | 工具链支持后按资产尺寸启用 | 允许 mip 0 存在 partial edge block | Cooker padding/尺寸对齐 |
| `timestamp-query` | 稳定 | 正式性能证据优先需要，非渲染正确性前提 | GPU frame/phase timing | 标记 unavailable；CPU timing 不冒充 GPU timing |
| `texture-component-swizzle` | 稳定（Chrome 143+） | 仅能删除真实转换/复制时启用 | texture view 通道重映射 | Cooker/runtime 显式通道布局 |
| `float32-filterable`、`float32-blendable`、`bgra8unorm-storage`、`clip-distances`、`dual-source-blending`、3D 压缩特性 | 稳定（注：`bgra8unorm` read-only storage 已在 Chrome 143 移除） | 按 consumer 和格式逐项启用 | 特定 attachment、sampling、blend、clip 或 3D asset path | 等价格式/Shader specialization，或拒绝相关配置 |

### Core 默认下限与桌面 Adapter 可协商上限（Limits 协商原则）

WebGPU 规范规定的 **Core 保证默认下限** 较为保守，但桌面独立显卡（Dawn D3D12 / Vulkan / Metal）普遍暴露更高硬件上限。Host 必须按 `adapter.limits` **只请求管线真实需要的值**，不盲目锁死 Core 最小默认值，也不无条件请求 adapter 全部最大值：

| Limit | Core 默认下限 | 桌面 NVIDIA/AMD Dawn 常见实际值 | EEngine 架构策略 |
| --- | ---: | ---: | --- |
| `maxStorageTexturesPerShaderStage` | `4` | `8` 以上 | 按需协商至 `<= 8`；不假设超过 adapter 上限 |
| `maxStorageBuffersPerShaderStage` | `8` | `10`–`16`+ | 桌面管线按需协商（如 `10`–`16`），尽量收紧以减少绑定税 |
| `maxSampledTexturesPerShaderStage` | `16` | `32`–`64`+ | 材质 `texture_2d_array` Bank 默认控制在 `<= 16`（保最大兼容），必要时按 `adapter.limits` 扩展 |
| `maxColorAttachmentBytesPerSample` | `32 B` | `64 B`+ | WebGPU 规范中 `rgba8unorm` 计为 **`8 B`**（非 4 B）、`rg32uint = 8 B`、`rgba32uint = 16 B`：**Fast Opaque MRT (`RT0+RT1+RT2`) = `24 B <= 32 B Core`** 吃满硬件 DCC；Extended MRT (`+RT3`) = `40 B` 按需协商至 `min(64, adapter)`（缺失时回退至 Compute） |

WebGPU 规范保证 core adapter 至少支持 BC，或同时支持 ETC2 与 ASTC；Cooker 必须生成有声明的 variant，Asset Store 再按实际启用能力选择。各现役管线按自身实际 Kernel 声明 `requiredFeatures` 与 `requiredLimits`。

## 2026 Core API 能力

Immediate Data 与 Transient Attachments 已进入 2026 WebGPU/WGSL 规范并在 Chrome 146–152 稳定发布，二者不是 `GPUFeatureName`，不得写入 `requiredFeatures`。

### Immediate Data（Chrome 149–152 稳定）

使用前同时验证：

- `GPUPipelineLayoutDescriptor.immediateSize` 和 pass encoder `setImmediates()` 的 API surface（验证失败抛出 `OperationError`）；
- `device.limits.maxImmediateSize` 满足所需字节数，默认 core limit 为 64 bytes；
- `navigator.gpu.wgslLanguageFeatures.has("immediate_address_space")`；
- WGSL 使用 `requires immediate_address_space;`，pipeline layout 显式声明 `immediateSize`。

它优先用于替代高频、小尺寸 pass/draw constants（如 Pass 索引、偏移、单帧小参数），消除每帧反复 `writeBuffer` 与临时 `createBindGroup()`。缺失时回退至同布局语义的 tiny uniform/ring-buffer specialization。

### Transient Attachments（Chrome 146 落地 / 149–150 严格化）

使用前验证 `GPUTextureUsage.TRANSIENT_ATTACHMENT` API surface，并只用于真正 render-pass-local、单 mip、单 array layer 的 2D attachment。Texture usage 固定为 `RENDER_ATTACHMENT | TRANSIENT_ATTACHMENT`，`viewFormats` 为空；render pass 对相应 aspect 使用 `loadOp: "clear"` / `storeOp: "discard"`。它不得再带 sampled/storage/copy usage，不得作为 resolve target、canvas texture 或后续 FrameProduct；禁止把跨 Pass 读取的 depth、G-Buffer、history 标为 transient。缺失时回退为普通 `RENDER_ATTACHMENT`。

## Shader 能力规则

- `enable f16;`、`enable clip_distances;`、`enable dual_source_blending;`、`enable subgroups;`、`enable primitive_index;`、`enable subgroup_size_control;` 和 `enable atomic_vec2u_min_max;` 只能出现在对应 `device.features` 已启用的模块 variant 中。
- Host 侧 `GPUFeatureName` `texture-formats-tier1` / `texture-formats-tier2` 与 WGSL language feature `texture_formats_tier1` / `readonly_and_readwrite_storage_textures` 属于不同命名空间，Renderer 必须双侧同时验证；缺失任一侧时走标准 specialization 或在创建资源前明确拒绝，不把 Shader 编译失败当作能力探测。
- 2026 Chrome 144–156 已稳定的关键 WGSL language features（均通过 `navigator.gpu.wgslLanguageFeatures.has(...)` 探测并声明 `requires ...;`）：
  - `uniform_buffer_standard_layout`（Chrome 144）：放松 Uniform Buffer 16 B 数组步长限制，便于与 Storage Buffer 共用紧凑结构体；
  - `subgroup_id`（Chrome 144）与 `subgroup_uniformity`（Chrome 145）：消除 Subgroup 均匀控制流误报与手动 lane 推导；
  - `texture_and_sampler_let`（Chrome 146）、`linear_indexing`（Chrome 147–148）、`swizzle_assignment`（Chrome 153–154）；
  - `immediate_address_space`（Chrome 149–150）：配合 `setImmediates()`；
  - `buffer_view`（Chrome 153–154）：允许 `bufferView<T>()` / `bufferArrayView<T>()` 对紧凑几何/材质缓冲做零拷贝多类型视图解释；
  - `fragment_depth`（Chrome 155–156）：允许在 `@builtin(frag_depth)` 声明 `less` / `greater` 深度模式**同时保留硬件 Early-Z**。
- **Fragment UAV 与 Early-Z 硬件铁律（波次 2 D3D12/Dawn 实测验证）**：WGSL 暂无 `[earlydepthstencil]` 属性；一旦 Fragment Shader 绑定任何 `var<storage, read_write>`（UAV，例如 VT 反馈写），D3D12/HLSL 驱动会强制退化为 **Late-Z**，导致 `depthCompare: "equal"` 硬件 Early-Z 剔除彻底失效（实测 Fast HW MRT 暴涨 `4.4×`：`2.07 → 9.06 ms`）。凡依赖 Early-Z 的硬件 MRT 着色器必须保持 **100% 无 UAV**，将稀疏反馈等副写迁至独立 Compute 探针。
- `subgroup-size-control` 隐式依赖 `subgroups`；`texture-formats-tier2` 隐式依赖 `texture-formats-tier1`，`texture-formats-tier1` 隐式依赖 `rg11b10ufloat-renderable`。未启用 `subgroup-size-control` 时，算法必须覆盖 `subgroupMinSize..subgroupMaxSize`，不得硬编码 32/64 lanes。
- f16 不能承载 VisibilityKey、稳定 handle、队列计数、depth comparison、world position accumulation 或 history identity；每个 f16 specialization 都要有数值误差和性能证据。

## 不进入能力基线（截至 2026-12 仍属实验/远期限制）

以下 6 类能力截至 2026-12 **仍未成为跨浏览器稳定生产 WebGPU 标准**，架构主路径严禁对其产生硬依赖（仅可在明确隔离的实验开关下追踪演进）：

1. **通用 Bindless / `GPUResourceTable`**：W3C 提案 `proposals/bindless.md` 已定稿主干，Dawn/Chrome 155–158 正在推进 `--enable-unsafe-webgpu` 下的实验特性 `chromium-experimental-sampling-resource-table`（初期仅覆盖采样纹理与采样器，不含异构 storage buffer）。架构对策：使用 `texture_2d_array` 物理 Bank + 按需少量 Draw 分箱，预留未来平滑替换为 `GPUResourceTable` 的接口边界。
2. **Multi-Draw-Indirect（MDI）**：Chrome 131 起仅以 `--enable-unsafe-webgpu` 实验特性 `chromium-experimental-multi-draw-indirect` 存在，尚未标准化稳定发布。架构对策：通过极少数（4–12 次）独立 `drawIndexedIndirect` 驱动大三角材质分箱。
3. **Mesh / Task Shaders** 与 **Hardware Ray Tracing（BVH / RT Core / RayQuery）**：W3C 路线图明确将其排在 Bindless 稳定之后，目前无稳定标准与浏览器实现。架构对策：坚持 Compute Cluster Culling + Hybrid SW/HW 光栅，以及硬件三线性 3D SDF + 屏幕空间 HiZ + Surface Cache 软光追 GI/反射。
4. **Buffer Device Address（原始 GPU 指针）与 跨工作组全局相干内存（Coherent Global Memory）**：安全模型禁止裸指针，亦缺乏 DX12/Vulkan 式单 Pass 全局相干 SPD（因此原生 2–3 Pass TSR 比强行移植 14-Pass FSR3 更契合 WebGPU）。
5. **通用 64-bit 整数算术（`u64`/`i64`）与通用 64-bit 原子加减**：仅 `atomic-vec2u-min-max`（64-bit 原子 min/max）进入标准，不要假设通用 `u64` 类型或 `atomicAdd(u64)`。
6. **显式多队列 Async Compute**：WebGPU 仅暴露单逻辑 `GPUQueue`，无法像 DX12/Vulkan 显式在异步计算队列重叠阴影/GI 与主光栅。因此在 WebGPU 中**大幅削减 Pass 数量与 UAV 屏障（将 56–65+ Pass 压至 ~18–22 Pass）**是决定帧率的核心杠杆。

## Capability record

Renderer 初始化后必须冻结一份 capability record，至少包含：

```text
adapter identity + fallback flag
requested featureLevel / observed core-features-and-limits
adapter features & adapter limits
requested features and limits
device features and limits
WGSL language features (incl. immediate_address_space / buffer_view / fragment_depth / subgroup_uniformity)
immediate-data API + maxImmediateSize
transient-attachment API
selected shader/format/compression specializations (incl. atomic-vec2u-min-max & texture-formats-tier2 status)
TextureBindingSet / resident 2d-array bank policy
```

FrameGraph/pipeline cache key 记录影响布局、Shader 或资源格式的 specialization。综合 benchmark 保存完整 capability fingerprint；fallback 改动只补命中的正确性/parity 验证。

## 更新规则

1. 每次浏览器、`@webgpu/types` 或 WebGPU/WGSL 规范升级，重新核对 feature enum、feature dependency、limits、WGSL enable/language extensions 和 CTS。
2. 规范语义以 GPUWeb/WGSL 为准；MDN 的 Baseline/compatibility 状态只决定探测和发布范围，不改变 API 语义。
3. 只在生产 owner、fallback、feature-off、验证和 provenance 均有落点时，把能力从“候选”提升为生产 specialization。
4. 源码与真实验证记录反映已落地能力和差距；ADR 记录改变产品能力线的长期决定；未提升的研究资料不覆盖本页。
