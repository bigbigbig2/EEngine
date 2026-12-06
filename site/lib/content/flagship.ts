import type { Locale } from "@/lib/i18n/config";

type LText = readonly [string, string];
export const t = (v: LText, locale: Locale) => v[locale === "en" ? 0 : 1];

export type HeroMilestone = {
  value: string;
  unit?: LText;
  label: LText;
  sub: LText;
};

export const heroMilestones: HeroMilestone[] = [
  {
    value: "1.62B",
    unit: ["tris", "面"],
    label: ["Virtual Geometry Streaming", "虚拟几何按需流送能力"],
    sub: ["64-Tri Meshlet · 2-Pass HZB", "全 GPU 网格簇剔除与 4-Bank 驻留"]
  },
  {
    value: "USD / glTF",
    label: ["Dual Industry Standards", "双行业标准资产原生加载"],
    sub: ["Offline C++ + Browser WASM Cooker", "离线 C++ 与浏览器多线程 WASM 烘焙"]
  },
  {
    value: "4.0×",
    unit: ["BC7", "BC7"],
    label: ["Browser GPU Transcoding", "浏览器端实时 GPU 纹理压缩"],
    sub: ["100% Pure MIT · -75% VRAM", "纯 MIT 内核 · 显存占用直降 75%"]
  },
  {
    value: "89",
    unit: ["FPS", "FPS"],
    label: ["1080p Full-Stack Rendering", "1080p 全特效实时流畅运行"],
    sub: ["11.2 ms · Single Queue Submit", "单队列提交 · 内置硬件时间戳剖析"]
  }
];

export type CapabilityDeepDive = {
  id: string;
  index: string;
  eyebrow: LText;
  title: LText;
  summary: LText;
  diagram: string;
  diagramAlt: LText;
  diagramCaption: LText;
  points: readonly { lead: LText; body: LText }[];
  metrics: readonly { label: string; value: LText }[];
};

export const capabilityDeepDives: CapabilityDeepDive[] = [
  {
    id: "visibility-shading",
    index: "01",
    eyebrow: ["VISIBILITY BUFFER · NATIVE MATERIAL GRAPH", "可见性缓冲与原生 WGSL 材质编译"],
    title: [
      "8 B/px Visibility Buffer & Zero-VM Native WGSL",
      "6× 带宽瘦身，材质节点直译原生 WGSL"
    ],
    summary: [
      "EEngine eliminates bloated 48 B/px multi-MRT G-Buffers and Uber-Shader branch bloat. Primary raster writes only a compact 8 B/px winner key and Reverse-Z FP32 depth, then evaluates compiled per-topology ExecutionBins at full native rate.",
      "彻底抛弃动辄 48 B/px 的巨型延迟 G-Buffer 与分支膨胀的 Uber-Shader。主可见性光栅仅写出每像素 8B 赢家身份键与 Reverse-Z 深度，随后按真实材质拓扑分桶间接派发编译期裁剪后的原生 WGSL 着色核。"
    ],
    diagram: "/diagrams/visibility-native-shading.svg",
    diagramAlt: [
      "Visibility Buffer bandwidth comparison and Material Graph to Native WGSL compilation architecture",
      "可见性缓冲带宽对比与 Material Graph 原生 WGSL 编译架构图"
    ],
    diagramCaption: ["FIG 03 · VISIBILITY BUFFER & NATIVE COMPILER", "图 03 · 可见性缓冲与原生材质编译链路"],
    points: [
      {
        lead: ["6× Less Per-Pixel Bandwidth", "带宽直降 6 倍"],
        body: [
          "Compact ABI5 rg32uint visibility keys preserve full instance slot, cluster descriptor, and primitive identity without storing heavy G-Buffer attributes.",
          "紧凑 ABI5 rg32uint 键完整保留实例槽、集群描述符与图元 ID，把省下的 40 B/px 带宽全部释放给 GI、VSM 与高分辨率着色。"
        ]
      },
      {
        lead: ["Compile-Time DCE & Explicit Gradients", "编译期死代码裁剪与解析梯度"],
        body: [
          "Material Graph compiles through Typed IR to prune unused clearcoat/tangent paths automatically and lowers sampling to continuous explicit gradients.",
          "经类型化 IR 自动裁除未使用的清漆与切线分支，采用连续解析显式梯度采样虚拟纹理，兼顾节点自由度与手写 Shader 效率。"
        ]
      },
      {
        lead: ["Zero VM Fallback & Bin Merging", "零虚拟机回退与分桶合并"],
        body: [
          "CPU command count scales only with unique ExecutionBins—never with material instance count—while GPU decides exact dispatch work with zero same-frame readback.",
          "CPU 编码命令仅随独立 ExecutionBin 增长而与实例数解耦，GPU 全权驱动间接派发且零本帧 CPU 回读。"
        ]
      }
    ],
    metrics: [
      { label: "VISIBILITY KEY", value: ["8 B / px", "8 B / 像素"] },
      { label: "SHADING PATH", value: ["Native WGSL", "零 VM 原生编译"] },
      { label: "COLOR PIPELINE", value: ["Rec.2020 HDR", "预曝光宽色域"] }
    ]
  },
  {
    id: "lighting-gi",
    index: "02",
    eyebrow: ["LIGHTING · VSM SHADOWS · MODULAR LUMEN GI", "全物理光照、虚拟阴影与动态 GI 三步联动"],
    title: [
      "Full Physical Lights, Split VSM & Hardware-RT-Free Dynamic GI",
      "全物理光源、静动分离 VSM 与免光追动态全局光"
    ],
    summary: [
      "Supports directional, point, spot, and LTC RectAreaLights alongside demand-paged Virtual Shadow Maps. Modular Lumen GI pairs two-level sparse World SDF and a surface radiance cache with XeGTAO and FidelityFX SSSR in an energy-conserving three-step synergy.",
      "完整覆盖平行光、点光、聚光与基于 LTC 的矩形面光源，配合按需分页的静动分离 VSM 与多路灯 Local VSM；Modular Lumen 动态 GI 与 XeGTAO、FidelityFX SSSR 三步能量守恒联动，无需硬件光追与离线烘焙。"
    ],
    diagram: "/diagrams/lighting-vsm-lumen-gi.svg",
    diagramAlt: [
      "Physical lighting, Virtual Shadow Maps, and Modular Lumen GI with XeGTAO and SSSR architecture",
      "全物理光照、VSM 阴影与 Modular Lumen GI · XeGTAO · SSSR 三步联动架构图"
    ],
    diagramCaption: ["FIG 04 · LIGHTING, VSM & LUMEN GI SYNERGY", "图 04 · 光照、VSM 阴影与 GI 三步联动架构"],
    points: [
      {
        lead: ["LTC RectAreaLights & Local VSM", "LTC 矩形面光与多局部灯 VSM"],
        body: [
          "Linearly Transformed Cosines evaluate large indoor fixtures accurately, while static/dynamic VSM caching and Local VSM keep street and architectural shadows razor-sharp.",
          "精准积分大型室内灯箱与矩形面光源，静动分离阴影缓存让静态场景近乎零重光栅，局部拓扑失效精准应对动态物体。"
        ]
      },
      {
        lead: ["Non-Blocking World SDF & Surface Cache", "不阻塞首帧的稀疏 SDF 与表面缓存"],
        body: [
          "Two-level sparse clipmap SDF and world surface cache initialize via trailing frame transactions so enabling GI never stalls initial startup.",
          "两级环形稀疏 World SDF 与世界表面辐亮度缓存通过尾随事务平滑就绪，开启 GI 时首帧出图耗时与关闭 GI 同量级。"
        ]
      },
      {
        lead: ["GI · XeGTAO · SSSR Energy Synergy", "GI · AO · 反射能量守恒协同"],
        body: [
          "XeGTAO automatically tightens to short-range contact occlusion under GI, while dual-history Base/Clearcoat SSSR falls back cleanly to surface cache for offscreen hits.",
          "开 GI 时 XeGTAO 自动收缩为近场接触遮蔽杜绝双重黑泥；双层清漆 SSSR 在屏幕未命中时无缝回落世界表面缓存补全反射。"
        ]
      }
    ],
    metrics: [
      { label: "AREA LIGHTS", value: ["LTC Exact", "LTC 矩形面光"] },
      { label: "DYNAMIC GI", value: ["Zero RT / Bake", "免光追免烘焙"] },
      { label: "REFLECTIONS", value: ["Base + Coat", "双层清漆历史"] }
    ]
  },
  {
    id: "world-post",
    index: "03",
    eyebrow: ["PHYSICAL WORLD · VEGETATION · CINEMA POST", "物理大气、动态天气植被与电影级后处理"],
    title: [
      "Living Weather Ecology Meets Cinema Optical Post-Process",
      "全动态自然大世界，直通电影级光学成片"
    ],
    summary: [
      "From Hillaire multi-scattering sky, 3D Froxel fog, interleaved clouds, and occluded rain/snow storms to wind-driven GPU ground cover and impostor forests—seamlessly resolved into dual-path Inline TAA / FSR3 and physically based lens optics.",
      "内置完整的自然世界与影视镜头链路：涵盖 Hillaire 物理天空、3D Froxel 体积雾、交错体积云、带遮挡的动态雨雪与雷电、全局风场草海与八面体森林，无缝衔接入双轨超分与电影光学后处理。"
    ],
    diagram: "/diagrams/world-weather-post.svg",
    diagramAlt: [
      "Physical atmosphere, dynamic weather, vegetation ecology, and cinematic post-process pipeline diagram",
      "物理大气、动态天气植被生态与电影级后处理合成链路架构图"
    ],
    diagramCaption: ["FIG 05 · WORLD ECOLOGY & CINEMA POST", "图 05 · 物理环境生态与电影级后处理链路"],
    points: [
      {
        lead: ["6 Dynamic Weather States & Occlusion", "全动态雨雪天气与物理遮挡"],
        body: [
          "Smooth transitions across clear sun, clouds, thunderstorms, and snow with precipitation occlusion so interiors stay dry beneath roofs.",
          "晴空、多云、暴雨雷电与降雪无缝过渡，降雨降雪自动感知屋檐与建筑遮挡（室内不穿帮），联动地面湿润/积雪与雷电散射。"
        ]
      },
      {
        lead: ["GPU Ground Cover & Octahedral Forests", "大规模 GPU 草海与八面体森林"],
        body: [
          "Unified GlobalWindField drives 150K+ terrain-conformal grass blades and near-field trees, blending seamlessly into far-field Octahedral Impostors.",
          "全局风场统一驱动 15 万级地形贴合草海与近景几何树木，远景平滑衔接八面体替身（Octahedral Impostor）支撑广袤林海。"
        ]
      },
      {
        lead: ["Inline TAA / FSR3 & Cinema Optics", "双轨超分与物理镜头光学"],
        body: [
          "Single-pass Inline TAA at 1.0× switches cleanly to FidelityFX FSR3 below 1.0× with fence-exclusive history release, fused with Diaphragm DoF, Motion Blur, Auto Exposure, and AgX / 3D LUT.",
          "原生分辨率走单遍 Inline TAA，缩放自动切换 FSR3 并按 Fence 互斥释放旧历史；完整集成物理光圈景深、动态模糊、自动/局部曝光与 AgX / 3D LUT。"
        ]
      }
    ],
    metrics: [
      { label: "FROXEL FOG", value: ["8.39× Faster", "64 灯提速 8.39×"] },
      { label: "UPSCALING", value: ["TAA / FSR3", "Fence 互斥双轨"] },
      { label: "LENS OPTICS", value: ["DoF + Blur", "景深 · 动模 · AgX"] }
    ]
  },
  {
    id: "assets-devtools",
    index: "04",
    eyebrow: ["OPENUSD / GLTF · MIT GPU BC7 · BUILT-IN DEVTOOLS", "双标准资产烘焙、MIT GPU 压图与内置剖析台"],
    title: [
      "Industrial Asset Streaming & Built-In Tracy Hardware Profiler",
      "工业级资产流送闭环与零插件硬件剖析台"
    ],
    summary: [
      "Native OpenUSD and glTF 2.0 ingestion feeds offline C++ (MeshSDF BVH) and browser multi-threaded WASM cookers. At runtime, HTTP Range paging, built-in MIT WebGPU BC7/BC5 compression, and smoked-glass hardware timestamp profiling work out of the box.",
      "原生接入 OpenUSD 与 glTF 2.0，配套离线原生 C++ 与浏览器多线程 WASM 双端烘焙器；运行期通过 HTTP Range 分块流送、纯 MIT WebGPU 实时 BC7/BC5 压图与内置暗玻璃硬件时间戳剖析台形成完整工程闭环。"
    ],
    diagram: "/diagrams/assets-bc7-devtools.svg",
    diagramAlt: [
      "OpenUSD and glTF cooking pipeline, built-in MIT WebGPU BC7 compression, and built-in DevTools profiler diagram",
      "OpenUSD/glTF 烘焙流送、MIT GPU BC7 压图与内置 DevTools 架构图"
    ],
    diagramCaption: ["FIG 06 · ASSET STREAMING, MIT BC7 & DEVTOOLS", "图 06 · 资产流送、GPU 压图与内置剖析闭环"],
    points: [
      {
        lead: ["Dual C++ & Multi-Thread WASM Cookers", "C++ 离线与浏览器 WASM 双端烘焙"],
        body: [
          "Pre-cook billion-triangle worlds with BVH-accelerated MeshSDF offline, or cook standard assets directly inside the browser with WebAssembly threads.",
          "超大规模世界可由原生 C++ 离线一步烘焙并构建 BVH MeshSDF；常规模型亦可在浏览器端直接调用多线程 WASM 烘焙器即时转制。"
        ]
      },
      {
        lead: ["100% Pure MIT WebGPU BC7/BC5", "纯 MIT 许可浏览器端实时压图"],
        body: [
          "Built-in DirectXTex and Betsy compute shaders compress Albedo/ORM to BC7 and Normals to BC5 directly on the GPU, cutting VRAM usage by 75% with zero proprietary EULA risk.",
          "内置 DirectXTex + Betsy WGSL 计算核在显卡端直接完成 BC7/BC5 压图与虚拟纹理入池，显存直降 75%，彻底规避专有编码器授权限制。"
        ]
      },
      {
        lead: ["Zero-Plugin Smoked DevTools & Tracy", "开箱即用的烟熏暗玻璃剖析台"],
        body: [
          "Press F9 anytime to inspect diagnostic buffers, 120-frame GPU timestamp histograms, transient pool watermarks, multi-frame Capture Diffs, and Perfetto / Chrome Traces.",
          "按 F9 随时呼出同源烟熏暗玻璃调参面板与 120 帧硬件时间戳直方图，支持多帧 Capture 性能回归对比与 Perfetto / Chrome Trace 一键导出。"
        ]
      }
    ],
    metrics: [
      { label: "FORMATS", value: ["USD + glTF", "双工业标准"] },
      { label: "GPU BC7/BC5", value: ["100% MIT", "4.0× 实时压图"] },
      { label: "PROFILING", value: ["F9 DevTools", "硬件时间戳 + Trace"] }
    ]
  }
];

export type SpecColumn = {
  title: LText;
  tag: string;
  items: readonly { bold: LText; text: LText }[];
};

export const specMatrix: SpecColumn[] = [
  {
    title: ["Core & Scene", "核心与场景"],
    tag: "CORE",
    items: [
      { bold: ["WebGPU Native", "WebGPU 原生"], text: ["Capability negotiation & subgroups", "现代硬件特性自动协商"] },
      { bold: ["FrameGraph", "声明式帧图"], text: ["Single submit & transient pools", "单队列提交与瞬态池回收"] },
      { bold: ["Scene Graph", "场景图"], text: ["Node3D hierarchy & change sets", "层级节点与增量变更集"] },
      { bold: ["InstanceSet", "海量实例组"], text: ["Shared GPU instance publication", "跨视图共享实例发布"] },
      { bold: ["SkinnedMesh", "骨骼动画"], text: ["Skinning & AnimationClip playback", "骨骼蒙皮与关键帧动画"] },
      { bold: ["Cameras", "相机控制"], text: ["Reverse-Z, Orbit & FirstPerson", "逆向深度、轨道与第一人称"] }
    ]
  },
  {
    title: ["Geometry, Materials & Assets", "几何、材质与资产"],
    tag: "ASSETS",
    items: [
      { bold: ["Virtual Geometry", "虚拟几何"], text: ["64-Tri Meshlet + 2-Pass HZB", "网格簇层次剔除与双遍 HZB"] },
      { bold: ["Visibility Buffer", "可见性缓冲"], text: ["8 B/px winner key fused shading", "8B 赢家键取代巨型 G-Buffer"] },
      { bold: ["Material Graph", "原生材质图"], text: ["Compiles to native WGSL (no VM)", "直译原生 WGSL，零 VM 回退"] },
      { bold: ["Virtual Texture", "虚拟纹理"], text: ["Demand paging + min-mip fallback", "延迟反馈分页与最低 Mip 兜底"] },
      { bold: ["MIT GPU BC7/BC5", "MIT GPU 压图"], text: ["DirectXTex + Betsy WGSL (-75%)", "浏览器实时压图省 75% 显存"] },
      { bold: ["OpenUSD & glTF", "双标准工作流"], text: ["Offline C++ & browser WASM cook", "双工业格式与双端烘焙流送"] }
    ]
  },
  {
    title: ["Lighting, Shadows & World", "光照、阴影与环境"],
    tag: "WORLD",
    items: [
      { bold: ["Physical Lights", "全物理光源"], text: ["Sun, Point, Spot & LTC RectArea", "太阳/点/聚光与 LTC 矩形面光"] },
      { bold: ["VSM & Local VSM", "虚拟阴影图"], text: ["Static/dynamic split & local lights", "静动分离缓存与多路灯软阴影"] },
      { bold: ["Modular Lumen GI", "动态全局光"], text: ["Sparse SDF + Surface Cache + Probes", "免光追免烘焙实时多弹 GI"] },
      { bold: ["XeGTAO & SSSR", "遮蔽与反射"], text: ["Bent AO + Base/Coat & offscreen", "保边方向遮蔽与双层清漆反射"] },
      { bold: ["Weather & Sky", "大气与天气"], text: ["Hillaire sky, Froxel, clouds, rain/snow", "物理天空、体积雾云、雨雪雷电"] },
      { bold: ["Vegetation", "大规模植被"], text: ["GlobalWind, GPU grass & impostors", "全局风场、GPU 草海与八面体森林"] }
    ]
  },
  {
    title: ["Post-Process & DevTools", "后处理与工具链"],
    tag: "POST",
    items: [
      { bold: ["Dual Upscaling", "双轨超分"], text: ["Inline TAA (1.0×) / FidelityFX FSR3", "单遍 TAA 与 FSR3 互斥切换"] },
      { bold: ["Cinema Optics", "镜头光学"], text: ["Diaphragm DoF & Motion Blur", "物理光圈景深与动态模糊"] },
      { bold: ["Exposure & Bloom", "曝光与泛光"], text: ["GPU Auto/Local exposure & up0 Bloom", "免刷新自动曝光、局部曝光与泛光"] },
      { bold: ["Color Grading", "电影调色"], text: ["Rec.2020 HDR, AgX & 3D .cube LUT", "宽色域 HDR、AgX 与 3D LUT"] },
      { bold: ["Transparency", "有序透明"], text: ["4-layer ordered + WBOIT tail", "4 近层有序透明与加权混合"] },
      { bold: ["Built-In DevTools", "内置剖析台"], text: ["Smoked panel, Tracy GPU & Perfetto", "暗玻璃调参台、硬件测时与导出"] }
    ]
  }
];

export const comparisonRows: readonly {
  axis: LText;
  webgl: LText;
  desktop: LText;
  eengine: LText;
}[] = [
  {
    axis: ["Geometry & Scale", "几何与大场景"],
    webgl: ["CPU per-object draw loops stall main thread at scale", "CPU 逐物体提交，复杂大场景主线程瓶颈明显"],
    desktop: ["Nanite virtualized geometry & hybrid micro-tri raster", "Nanite 虚拟几何与微三角光栅"],
    eengine: ["GPU wave culling + 64-tri meshlet streaming (1.62B verified)", "全 GPU 网格簇剔除 + 4-Bank 按需流送（验证 1.62B 源面）"]
  },
  {
    axis: ["Lighting & GI", "光照与全局光"],
    webgl: ["Cascaded shadow maps + offline baked lightmaps", "级联阴影 + 离线静态 Lightmap 烘焙"],
    desktop: ["Virtual Shadow Maps + hardware/software Lumen GI", "VSM 虚拟阴影 + Lumen 动态 GI"],
    eengine: ["Static/dynamic VSM + Local VSM + LTC area lights + Modular Lumen GI", "静动分离 VSM + Local VSM + LTC 矩形面光 + 免光追动态 GI"]
  },
  {
    axis: ["Materials & Textures", "材质与纹理"],
    webgl: ["Uber-Shader macro permutations + whole-texture uploads", "Uber-Shader 宏组合 + 整图下载上传显存"],
    desktop: ["Graph-compiled native shaders + virtual texturing", "节点图编译原生着色器 + 虚拟纹理"],
    eengine: ["Material Graph → native WGSL + VT + built-in MIT GPU BC7/BC5", "Material Graph 直译 WGSL + 虚拟纹理 + 内置 MIT GPU BC7"]
  },
  {
    axis: ["World & Post", "自然与电影质感"],
    webgl: ["Assembled manually from fragmented third-party plugins", "依赖大量第三方插件手工拼装效果"],
    desktop: ["Turnkey dynamic weather, foliage, and film post-process", "开箱即用完整天气、植被与电影后处理"],
    eengine: ["Native rain/snow/clouds/Froxel, GPU grass/impostors, DoF, TAA/FSR3", "原生集成雨雪云雾、植被风场、景深/动模、AgX LUT 与 TAA/FSR3"]
  },
  {
    axis: ["Delivery & Profiling", "部署与调优"],
    webgl: ["Instant browser load; relies on external frame capture", "浏览器直开，缺少原生硬件帧剖析"],
    desktop: ["Multi-GB native installs and per-platform builds", "动辄数十 GB 客户端安装与多平台编译"],
    eengine: ["Zero-plugin browser runtime · OpenUSD/glTF · built-in Tracy DevTools", "浏览器零插件即开 · OpenUSD/glTF · 内置暗玻璃硬件剖析台"]
  }
];
