---
id: visibility
kind: domain
owner: visibility
state: current
verifies:
  files:
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/gpu/ResidentClusterHeap.ts
    - engine/src/gpu/ResidentClusterAbi.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/shaders/native_packet_visibility.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/vsm/VsmReceiverDemandPass.ts
    - engine/src/gpu/GpuVsmAdmissionAbi.ts
    - engine/src/shaders/vsm_allocate_pages.ts
---
# Visibility

- [ResidentClusterHeap](../../engine/src/gpu/ResidentClusterHeap.ts) 持有设备共享的常驻 cluster 描述符。View 读取当前实例与 Product 发布，形成分层遍历、遮挡恢复和有界 raster packet 的实际工作。包容量由完整几何域与设备限制准入。
- [ViewGeometryExecution](../../engine/src/render/ViewGeometryExecution.ts) 编码 [Native packet visibility](../../engine/src/shaders/native_packet_visibility.ts)。[VisibilityKey ABI 5](../../engine/src/gpu/GpuVisibilityKeyAbi.ts) 是 `rg32uint`，第一字为实例槽，第二字为 24 位 resident descriptor 槽与 8 位 primitive。winner 通过冻结的 frame context 取得几何，并在 packet scratch 复用后保持可解码。
- [FrameProgramLowering](../../engine/src/render/program/FrameProgramLowering.ts) 把最终 winner、深度和该帧的几何绑定交给 NativeSurface 与直接效果消费者。图内生产、消费和提交在同一帧事务中完成。
- PerfV6 M3 在 resident cluster 中写入保守法线锥，由 View selection 消费。Indexed packet 用簇内共享投影和保守微三角剔除生成实际索引，同 View 的主视图、透明与阴影按各自条件共享实例快照。主视图光栅剔除不改变独立 Exact Query cut。详见 [PerfV6 M3](../implementation/eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11.md)。
- 阴影使用独立世界需求和几何路径。[VSM geometry raster](../../engine/src/render/vsm/VsmGeometryRaster.ts) 与 [receiver demand](../../engine/src/render/vsm/VsmReceiverDemandPass.ts) 消费对应场景发布。VSM owner 管页表、atlas、局部失效和最后 fence。
- PerfV6 M4 由 `publish_dirty` 在选中页工作记录中发布投影 cell 和物理原点。几何准备、SAT、顶点和 MASK 消费同一记录，随后由原页提交路径发布。详见 [PerfV6 M4](../implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md)。

变更 G5、工作提交或 winner ABI 查 [虚拟几何执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。阴影算法与验证查 [VSM 执行记录](../implementation/eengine-vsm-quality-execution-2026-10.md)。旧 `r32uint`、FrameGeometryArena 和早期 VSM 报告可从 `afde158a6ade1a89eea6ba47189e974f1859eb4d:docs/domains/visibility.md` 追溯。
