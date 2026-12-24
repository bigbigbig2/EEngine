import assert from "node:assert/strict";
import test from "node:test";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Color } from "../../.test-dist/core/Color.js";
import { observeNativeMaterial } from "../../.test-dist/material/NativeMaterialMutation.js";

test("shared authored components, replacement, numeric inputs and detachment notify live scenes", () => {
  const a = new StandardMaterial(),
    b = new StandardMaterial();
  b.diffuse_color = a.diffuse_color;
  let first = 0,
    second = 0;
  const detachA = observeNativeMaterial(a, () => first++);
  const detachB = observeNativeMaterial(b, () => second++);
  a.diffuse_color.r = 0.5;
  assert.deepEqual([first, second], [1, 1]);
  a.diffuse_color.r = 0.5;
  assert.deepEqual([first, second], [1, 1]);
  const shared = a.diffuse_color;
  a.diffuse_color = new Color(0.2, 0.3, 0.4);
  shared.g = 0.4;
  assert.deepEqual([first, second], [2, 2]);
  a.diffuse_color.b = 0.8;
  a.ambient_factors.a = 0.3;
  a.appearance_inputs.set("gain", [0.7]);
  assert.equal(first, 5);
  a.appearance_inputs.get("gain")[0] = 0;
  assert.equal(
    a.appearance_inputs.get("gain")[0],
    Math.fround(0.7),
    "get must not expose mutable owner storage",
  );
  a.appearance_inputs.set("gain", [0.7]);
  assert.equal(first, 5);
  detachA();
  detachB();
  a.diffuse_color.r = 0.9;
  shared.a = 0.2;
  assert.deepEqual([first, second], [5, 2]);
});

// Cause is internal and exact, including nested general edits from a listener.
test("native optical value notification never tags unrelated or nested edits",()=>{
  const material=new StandardMaterial(),observed=[];
  let nested=false;
  material.onChanged.add(()=>{if(nested){nested=false;material.roughness_factor=.31;}});
  const detach=observeNativeMaterial(material,only=>observed.push(only));
  material.attenuation_color.set(1,.4,.2);
  material.attenuation_distance=.6;
  material.diffuse_color.r=.3;
  nested=true;material.attenuation_color.g=.35;
  assert.deepEqual(observed,[true,true,false,false,true]);
  detach();material.attenuation_color.g=.36;assert.equal(observed.length,5);
});
