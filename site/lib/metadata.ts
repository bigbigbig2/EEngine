import type { Metadata } from "next";
export const siteMetadata: Metadata = {
  metadataBase: new URL(process.env.SITE_URL ?? "http://localhost:3000"),
  title: { default: "EEngine — 浏览器原生次世代 WebGPU 3D 渲染引擎", template: "%s — EEngine" },
  description: "基于 WebGPU 与全 GPU-Driven 架构构建的浏览器次世代 3D 渲染引擎，覆盖虚拟几何、原生材质编译、动态全局光照、物理气象生态与内置硬件帧剖析。",
  robots: process.env.SITE_URL ? { index: true, follow: true } : { index: false, follow: false }
};
