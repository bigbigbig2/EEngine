export type GeometryVertexDataType =
  | "int8"
  | "uint8"
  | "int16"
  | "uint16"
  | "int32"
  | "uint32"
  | "float32"
  | "float64";

export function geometryVertexDataTypeBytes(type: GeometryVertexDataType): number {
  switch (type) {
    case "int8":
    case "uint8":
      return 1;
    case "int16":
    case "uint16":
      return 2;
    case "int32":
    case "uint32":
    case "float32":
      return 4;
    case "float64":
      return 8;
  }
}

export function decodeGeometryVertexComponent(
  value: number,
  type: GeometryVertexDataType,
  normalized: boolean
): number {
  if (!normalized) {
    return value;
  }
  switch (type) {
    case "int8":
      return Math.max(value / 127, -1);
    case "uint8":
      return value / 255;
    case "int16":
      return Math.max(value / 32767, -1);
    case "uint16":
      return value / 65535;
    case "int32":
      return Math.max(value / 2147483647, -1);
    case "uint32":
      return value / 4294967295;
    case "float32":
    case "float64":
      return value;
  }
}
