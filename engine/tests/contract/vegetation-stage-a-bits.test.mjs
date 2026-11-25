// M2-0-5: stage-a component transforms must round-trip bit-exactly (−0, subnormals included).
import test from "node:test";
import assert from "node:assert/strict";
import { f32BitsText, parseF32Text, componentLine } from "../../tools/vegetation/assembly-stage-a.mjs";

const bitsOf = (v) => {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setFloat32(0, v, true);
  return dv.getUint32(0, true);
};
const fromBits = (u) => {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setUint32(0, u, true);
  return dv.getFloat32(0, true);
};

const SAMPLES = [
  0, -0, 1, -1, 0.1, -123.456, 3.4028234663852886e38, -3.4028234663852886e38,
  fromBits(0x00000001), fromBits(0x80000001), fromBits(0x007fffff), fromBits(0x00800000),
  Math.fround(Math.PI), Math.fround(1e-7),
];

test("f32 bit text round-trips placement values bit-exactly", () => {
  for (const v of SAMPLES) {
    const text = f32BitsText(v);
    assert.match(text, /^0x[0-9a-f]{8}$/);
    assert.equal(bitsOf(parseF32Text(text)), bitsOf(v), `bits for ${text}`);
  }
  assert.ok(Object.is(parseF32Text(f32BitsText(-0)), -0));
  assert.equal(f32BitsText(-0), "0x80000000");
  assert.equal(f32BitsText(fromBits(0x00000001)), "0x00000001");
});

test("component line keeps all 12 transform bit patterns", () => {
  const m12 = [-0, 1, 0, fromBits(0x80000001), 1, 0, 0, 0, 1, 2.5, -0, fromBits(0x00000001)];
  const tokens = componentLine(7, m12).split(" ");
  assert.equal(tokens[0], "c");
  assert.equal(tokens[1], "7");
  assert.equal(tokens.length, 14);
  tokens.slice(2).forEach((t, i) => assert.equal(bitsOf(parseF32Text(t)), bitsOf(Math.fround(m12[i]))));
});

test("decimal tokens still parse for hand-written jobs", () => {
  assert.equal(parseF32Text("0.5"), 0.5);
  assert.ok(Object.is(parseF32Text("-0"), -0));
});
