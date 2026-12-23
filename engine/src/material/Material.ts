/**
 * Material：定义材质参数、着色模型或材质资源绑定。
 */

import type { Texture } from "../texture/Texture.js";
import { DrawMode, DrawSide, TransparencyMode } from "./enums.js";

let nextMaterialId = 0;

export class Material {
  name = "";
  transparency_mode: number = TransparencyMode.Opaque;
  draw_mode: number = DrawMode.Triangles;
  draw_side: number = DrawSide.Front;
  declare readonly isMaterial: boolean;
  private readonly _id = nextMaterialId++;

  get id(): number {
    return this._id;
  }

  /** True when the material participates in transparent coverage (matches RendererCore shadow/bounds semantics). */
  get transparent(): boolean {
    return this.transparency_mode === TransparencyMode.Transparent;
  }

  equals(other: Material): boolean {
    return (
      Object.getPrototypeOf(this) === Object.getPrototypeOf(other) &&
      this.transparency_mode === other.transparency_mode &&
      this.draw_mode === other.draw_mode
    );
  }

  hash(): number {
    return this.transparency_mode ^ this.draw_mode;
  }

  get textures(): Texture[] {
    return [];
  }
}

Object.assign(Material.prototype, { isMaterial: true });

export { DrawMode, DrawSide, TransparencyMode };
