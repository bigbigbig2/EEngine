/**
 * BoxGeometry: owned source geometry, with no runtime meshlet construction.
 */

import { Attribute } from "./Attribute.js";
import { GeometryBuilder } from "./GeometryBuilder.js";
import { Geometry } from "./Geometry.js";
import type { SourceGeometry } from "../assets/SourceGeometry.js";
import { GeometryAttribute } from "./GeometryAttribute.js";

export function buildBoxMesh(
  width = 1,
  height = 1,
  depth = 1,
  segW = 1,
  segH = 1,
  segD = 1
): GeometryBuilder {
  const i = new GeometryBuilder();
  i.name = "Box";
  const r = Math.floor(segW);
  const s = Math.floor(segH);
  const a = Math.floor(segD);
  const o: number[] = [];
  const _: number[] = [];
  const c: number[] = [];
  const d: number[] = [];
  let u = 0;

  function l(
    e: number,
    t: number,
    n: number,
    rSign: number,
    sSign: number,
    aDim: number,
    iDim: number,
    lThick: number,
    f: number,
    h: number
  ): void {
    const m = aDim / f;
    const g = iDim / h;
    const p = aDim / 2;
    const v = iDim / 2;
    const A = lThick / 2;
    const b = f + 1;
    const w = h + 1;
    let x = 0;
    const y = new Float32Array(3);
    for (let row = 0; row < w; row++) {
      const iRow = row * g - v;
      for (let col = 0; col < b; col++) {
        y[e] = (col * m - p) * rSign;
        y[t] = iRow * sSign;
        y[n] = A;
        _.push(y[0]!, y[1]!, y[2]!);
        y[e] = 0;
        y[t] = 0;
        y[n] = lThick > 0 ? 1 : -1;
        c.push(y[0]!, y[1]!, y[2]!);
        d.push(col / f);
        d.push(1 - row / h);
        x += 1;
      }
    }
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < f; col++) {
        const nIdx = u + col + b * (row + 1);
        const rIdx = u + (col + 1) + b * (row + 1);
        const sIdx = u + (col + 1) + b * row;
        o.push(u + col + b * row, nIdx, sIdx);
        o.push(nIdx, rIdx, sIdx);
      }
    }
    u += x;
  }

  l(2, 1, 0, -1, -1, depth, height, width, a, s);
  l(2, 1, 0, 1, -1, depth, height, -width, a, s);
  l(0, 2, 1, 1, 1, width, depth, height, r, a);
  l(0, 2, 1, 1, -1, width, depth, -height, r, a);
  l(0, 1, 2, 1, -1, width, height, depth, r, s);
  l(0, 1, 2, -1, -1, width, height, -depth, r, s);

  i.index = Attribute.from(new Uint32Array(o), 1, "index");
  i.addAttribute(Attribute.from(new Float32Array(_), 3, GeometryAttribute.Position));
  i.addAttribute(Attribute.from(new Float32Array(c), 3, GeometryAttribute.Normal));
  i.addAttribute(Attribute.from(new Float32Array(d), 2, GeometryAttribute.Uv0));
  return i;
}

export function buildBoxSourceGeometry(
  width = 1,
  height = 1,
  depth = 1,
  segW = 1,
  segH = 1,
  segD = 1
): SourceGeometry {
  const geometry = buildBoxMesh(width, height, depth, segW, segH, segD);
  geometry.computeTangents();
  return geometry.toSourceGeometry({
    sourceId: `box:${width}:${height}:${depth}:${segW}:${segH}:${segD}`
  });
}

export class BoxGeometry extends Geometry {
  constructor(width = 1, height = 1, depth = 1) {
    super(buildBoxSourceGeometry(width, height, depth));
    this.name = "Box";
  }
}
