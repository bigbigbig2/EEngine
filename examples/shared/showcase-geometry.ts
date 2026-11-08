import { Geometry } from "../../engine/src/index.ts";
import { Attribute } from "../../engine/src/geometry/Attribute.ts";
import { GeometryBuilder } from "../../engine/src/geometry/GeometryBuilder.ts";
import { GeometryAttribute } from "../../engine/src/geometry/GeometryAttribute.ts";
export function geometry(
  name: string,
  positions: number[],
  normals: number[],
  uv: number[],
  indices: number[],
  colors?: number[]
): Geometry {
  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  if (normals.length) {
    builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  }
  builder.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  if (colors) {
    builder.addAttribute(Attribute.from(new Float32Array(colors), 3, GeometryAttribute.Color));
  }
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: name }));
}

export function sphere(): Geometry {
  const positions: number[] = [],
    normals: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  const rings = 64,
    segments = 96;
  for (let ring = 0; ring <= rings; ring++) {
    const phi = (ring / rings) * Math.PI;
    for (let segment = 0; segment <= segments; segment++) {
      const theta = (segment / segments) * Math.PI * 2;
      const n = [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
      positions.push(...n);
      normals.push(...n);
      uv.push(segment / segments, ring / rings);
    }
  }
  for (let ring = 0; ring < rings; ring++) {
    for (let segment = 0; segment < segments; segment++) {
      const a = ring * (segments + 1) + segment,
        b = a + segments + 1;
      if (ring > 0) {
        indices.push(a, a + 1, b);
      }
      if (ring < rings - 1) {
        indices.push(a + 1, b + 1, b);
      }
    }
  }
  return geometry("Weather shared sphere", positions, normals, uv, indices);
}

export function pane(): Geometry {
  return geometry(
    "Double sided laboratory panel",
    [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
    [0, 1, 2, 0, 2, 3]
  );
}
