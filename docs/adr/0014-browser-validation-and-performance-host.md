---
id: adr/0014-browser-validation-and-performance-host
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/src/runner/run-case.mjs
---
# ADR-0014: 独立浏览器验证与性能宿主

Status: accepted

## Context

Node 测试和示例页无法证明真实 WebGPU 初始化、GPU error、device loss、像素结果、资源销毁或可复现性能。

## Decision

`validation/` 是独立 package，拥有 case registry、浏览器生命周期、版本化协议、内容身份、错误聚合、capture/readback/counter、artifact 和 dispose。正式性能对照记录可核验的构建身份和固定 workload。

检查时机以 [VALIDATION](../VALIDATION.md) 为准。局部真实 GPU 可用命中的 oracle，完整接线、场景、画质与正式性能可在模块接通后用独立 Browser Case。Case 的 level 属于运行配置，结果证明到哪一级由实际输入、断言和消费者决定。

## Consequences

Case 结果区分 pass/fail/unsupported。大型 artifact 可外置，随结果保留稳定 id/hash 和可核查摘要。

## Verification

宿主自身验证协议版本、stale result、console/page/request/GPU error、device loss、timeout、artifact 完整性和资源销毁；证据字段遵循 [VALIDATION](../VALIDATION.md)。

延期验证及原因记入模块执行记录，随结论说明覆盖边界。
