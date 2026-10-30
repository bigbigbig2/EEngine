/**
 * DataType：负责纹理数据、采样参数和 GPU 纹理资源管理。
 */

export const DataType = {
  Uint8: "uint8",
  Uint16: "uint16",
  Uint32: "uint32",
  Uint64: "uint64",
  Int8: "int8",
  Int16: "int16",
  Int32: "int32",
  Int64: "int64",
  Float16: "float16",
  Float32: "float32",
  Float64: "float64",
} as const;

export type DataTypeName = (typeof DataType)[keyof typeof DataType];

export function inferDataTypeFromArray(data: ArrayLike<number> | ArrayBufferView): string {
  const ctor = (Object.getPrototypeOf(data) as { constructor: Function }).constructor;
  const float16Ctor = float16ArrayCtor();
  switch (ctor) {
    case Uint8Array:
    case Uint8ClampedArray:
      return DataType.Uint8;
    case Uint16Array:
      return DataType.Uint16;
    case Uint32Array:
      return DataType.Uint32;
    case Int8Array:
      return DataType.Int8;
    case Int16Array:
      return DataType.Int16;
    case Int32Array:
      return DataType.Int32;
    case Float32Array:
      return DataType.Float32;
    case float16Ctor:
      return DataType.Float16;
    case Array:
    case Float64Array:
      return DataType.Float64;
    default:
      throw new Error(`unsupported constructor type ${String(ctor)}`);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TypedArrayCtor = new (
  lengthOrBuffer: any,
  byteOffset?: number,
  length?: number,
) => ArrayBufferView & ArrayLike<number>;

function float16ArrayCtor(): TypedArrayCtor | undefined {
  const g = globalThis as { Float16Array?: TypedArrayCtor };
  return typeof g.Float16Array === "function" ? g.Float16Array : undefined;
}

const DATA_TYPE_CTOR: Record<string, TypedArrayCtor | undefined> = {
  [DataType.Uint8]: Uint8Array,
  [DataType.Uint16]: Uint16Array,
  [DataType.Uint32]: Uint32Array,
  [DataType.Int8]: Int8Array,
  [DataType.Int16]: Int16Array,
  [DataType.Int32]: Int32Array,
  [DataType.Float16]: float16ArrayCtor(),
  [DataType.Float32]: Float32Array,
  [DataType.Float64]: Float64Array,
};

export function ctorFromDataType(e: string): TypedArrayCtor {
  if (e === DataType.Float16) {
    const f16 = float16ArrayCtor();
    if (f16) return f16;
    throw new Error(`Unsupported data type '${e}'`);
  }
  const t = DATA_TYPE_CTOR[e];
  if (t === undefined) throw new Error(`Unsupported data type '${e}'`);
  return t;
}
