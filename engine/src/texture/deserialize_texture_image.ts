/**
 * deserialize_texture_image：负责纹理数据、采样参数和 GPU 纹理资源管理。
 */

import { BinaryReader } from "../loaders/BinaryReader.js";
import { TextureImage } from "./TextureImage.js";

export function deserialize_texture_image(buffer: ArrayBuffer, out: TextureImage = new TextureImage()): TextureImage {
  const e = BinaryReader.fromArrayBuffer(buffer);
  const n = e.readUint16();
  const r = e.readUint16();
  const s = e.readUint16();
  const a = e.readUint16();
  const i = e.readUTF8String() as string;
  const o = e.readUint32();
  const _ = new Uint8Array(o);
  e.readBytes(_, 0, o);
  out.width = n;
  out.height = r;
  out.depth = s;
  out.channel_count = a;
  out.data_type = i;
  out.source = _.buffer;
  return out;
}
