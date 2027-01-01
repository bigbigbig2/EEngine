import test from "node:test";
import assert from "node:assert/strict";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import {
  internalQuadraticSmooth, setInternalLightRadiometry, assertInternalLightRadiometryReady, assertInternalLightRadiometryInput
} from "../../.test-dist/light/InternalLightRadiometry.js";
import {
  POINT_LIGHT_RECORD_TYPE, RECT_AREA_LIGHT_RECORD_TYPE, SPOT_LIGHT_RECORD_TYPE, packPointLightRecord,
  packRectAreaLightRecord
} from "../../.test-dist/gpu/LightDatabase.js";

test("private authored falloff is copied exactly, defaults unchanged, and cannot publish an unsupported integral", () => {
  const a = new PointLight(), b = new PointLight(), r = new RectAreaLight();
  assert.equal(internalQuadraticSmooth(a), 0);
  assert.doesNotThrow(() => assertInternalLightRadiometryReady(a));
  assert.equal(packPointLightRecord(a).quadratic_smooth, 0);
  setInternalLightRadiometry(a, { kind: "quadratic-smooth", smooth: 1 });
  b.copy(a);
  assert.equal(internalQuadraticSmooth(b), 1);
  assert.equal(packPointLightRecord(b).quadratic_smooth, 1);
  assert.throws(() => assertInternalLightRadiometryReady(a), /UNRESOLVED_QUADRATIC_SMOOTH/);
  assert.throws(() => assertInternalLightRadiometryReady(b), /UNRESOLVED_QUADRATIC_SMOOTH/);
  const sampleDemand={opaqueLocal:"megaLightsV2",forwardOrTransparency:false,fogLocal:false};
  assert.doesNotThrow(()=>assertInternalLightRadiometryInput(b));
  assert.doesNotThrow(()=>assertInternalLightRadiometryReady(b,sampleDemand));
  assert.throws(()=>assertInternalLightRadiometryReady(b,{...sampleDemand,opaqueLocal:"direct"}),/UNRESOLVED_QUADRATIC_SMOOTH/);
  assert.throws(()=>assertInternalLightRadiometryReady(b,{...sampleDemand,forwardOrTransparency:true}),/UNRESOLVED_QUADRATIC_SMOOTH/);
  // Fog guards the actual Core8/alpha binding in FogView.encode.
  assert.doesNotThrow(()=>assertInternalLightRadiometryReady(b,{...sampleDemand,fogLocal:true}));
  b.casts_shadow=false;
  assert.doesNotThrow(()=>assertInternalLightRadiometryReady(b,{...sampleDemand,forwardOrTransparency:true}));
  b.casts_shadow=true;
  setInternalLightRadiometry(r, { kind: "quadratic-smooth", smooth: 0.005 });
  assert.equal(packRectAreaLightRecord(r).quadratic_smooth, Math.fround(0.005));
  assert.throws(() => assertInternalLightRadiometryReady(r), /UNRESOLVED_QUADRATIC_SMOOTH/);
  assert.throws(() => setInternalLightRadiometry(a, { kind: "quadratic-smooth", smooth: NaN }), /Invalid/);
  setInternalLightRadiometry(a);
  assert.equal(internalQuadraticSmooth(a), 0);
  assert.doesNotThrow(() => assertInternalLightRadiometryReady(a));
  assert.equal(internalQuadraticSmooth(b), 1);
  assert.equal(POINT_LIGHT_RECORD_TYPE.size,48);
  assert.equal(RECT_AREA_LIGHT_RECORD_TYPE.size,80);
  assert.equal(SPOT_LIGHT_RECORD_TYPE.size,80);
  assert.equal(POINT_LIGHT_RECORD_TYPE.fields.find(f=>f.name==="quadratic_smooth").offset,44);
  assert.equal(RECT_AREA_LIGHT_RECORD_TYPE.fields.find(f=>f.name==="quadratic_smooth").offset,76);
});
