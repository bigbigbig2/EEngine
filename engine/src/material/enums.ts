/**
 * enums：定义材质参数、着色模型或材质资源绑定。
 */

export const DrawMode = {
  Points: 0,
  Lines: 1,
  Triangles: 2,
} as const;
export type DrawMode = (typeof DrawMode)[keyof typeof DrawMode];

export const DrawSide = {
  Front: 0,
  Double: 1,
  Back: 2,
} as const;
export type DrawSide = (typeof DrawSide)[keyof typeof DrawSide];

export const TransparencyMode = {
  Opaque: 0,
  AlphaTested: 1,
  Transparent: 2,
} as const;
export type TransparencyMode = (typeof TransparencyMode)[keyof typeof TransparencyMode];
