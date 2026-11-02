import type { Metadata } from "next";
export const siteMetadata: Metadata = {
  metadataBase: new URL(process.env.SITE_URL ?? "http://localhost:3000"),
  title: { default: "EEngine — GPU-first WebGPU 实时渲染引擎", template: "%s — EEngine" },
  description: "实验性的 GPU-first、WebGPU 原生实时渲染引擎。探索真实示例、渲染技术与显式 GPU 架构。",
  robots: process.env.SITE_URL ? { index: true, follow: true } : { index: false, follow: false }
};
