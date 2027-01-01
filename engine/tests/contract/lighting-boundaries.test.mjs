import test from "node:test";
import assert from "node:assert/strict";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { SpotLight } from "../../.test-dist/light/SpotLight.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import "../webgpu-test-globals.mjs";
import {
  LIGHT_FLAG_SOURCE_SHADOW, LIGHT_FLAG_CASTS_SHADOW, LIGHT_SHADOW_SLOT_NONE, LIGHT_VISIBILITY_ROUTE, localLightVisibilityRoute, supportsLocalShadowAtlas,
  packPointLightRecord,
  packSpotLightRecord,
  packDirectionalLightRecord
} from "../../.test-dist/gpu/LightDatabase.js";
import {
  lightSphereDistanceAttenuation,
  spotLightAttenuation
} from "../oracle/reference/retired-DirectLightingReference.mjs";

test("finite spherical support is cutoff plus emitter radius; zero cutoff is unbounded", () => {
  assert.equal(lightSphereDistanceAttenuation(2.5, 2, 1), 0.140625);
  assert.equal(lightSphereDistanceAttenuation(3, 2, 1), 0);
  assert.equal(lightSphereDistanceAttenuation(10, 0, 0), 0.01);
  assert.equal(spotLightAttenuation(0.5, 0.5, 0.5), 1);
  assert.equal(spotLightAttenuation(0.5, 0.5, 0.49), 0);
});

test("authored shadow request without an actual atlas slot remains exact-demand", () => {
  for (const [Type, pack] of [
    [PointLight, packPointLightRecord],
    [SpotLight, packSpotLightRecord],
    [DirectionalLight, packDirectionalLightRecord]
  ]) {
    const light = new Type();
    assert.equal(light.casts_shadow, true);
    assert.equal(light._gpu_shadowmap_id, -1);
    const record=pack(light);
    assert.equal(record.flags & LIGHT_FLAG_CASTS_SHADOW,0);
    assert.ok((record.flags & LIGHT_FLAG_SOURCE_SHADOW)!==0);
    assert.equal(record.shadow_id,LIGHT_SHADOW_SLOT_NONE);
    assert.equal(localLightVisibilityRoute(record.flags,record.shadow_id),LIGHT_VISIBILITY_ROUTE.exact);
  }
});

test("only finite actual Point/Spot atlas slots carry atlas visibility", () => {
  for(const [Type,pack] of [[PointLight,packPointLightRecord],[SpotLight,packSpotLightRecord]]){
    const light=new Type();
    light.distance=4;
    light._gpu_shadowmap_id=0;
    assert.ok(supportsLocalShadowAtlas(light));
    let record=pack(light);
    assert.equal(record.shadow_id,0);
    assert.equal(localLightVisibilityRoute(record.flags,record.shadow_id),LIGHT_VISIBILITY_ROUTE.atlas);
    light._gpu_shadowmap_id=0x7fffffff; // previously a false raster slot
    record=pack(light);
    assert.equal(record.shadow_id,LIGHT_SHADOW_SLOT_NONE);
    assert.equal(localLightVisibilityRoute(record.flags,record.shadow_id),LIGHT_VISIBILITY_ROUTE.exact);
    light._gpu_shadowmap_id=0;
    light.distance=0; // physical unbounded support cannot fit a guessed far plane
    record=pack(light);
    assert.equal(record.shadow_id,LIGHT_SHADOW_SLOT_NONE);
    assert.equal(localLightVisibilityRoute(record.flags,record.shadow_id),LIGHT_VISIBILITY_ROUTE.exact);
    light.casts_shadow=false;
    record=pack(light);
    assert.equal(localLightVisibilityRoute(record.flags,record.shadow_id),LIGHT_VISIBILITY_ROUTE.unshadowed);
  }
  const directional=new DirectionalLight();
  directional._gpu_shadowmap_id=0;
  const record=packDirectionalLightRecord(directional);
  assert.equal(record.shadow_id,LIGHT_SHADOW_SLOT_NONE);
  assert.equal(localLightVisibilityRoute(record.flags,record.shadow_id),LIGHT_VISIBILITY_ROUTE.exact);
});

test("local-light identity rejects unrepresentable slots without truncation", async () => {
  const { localLightId } = await import("../../.test-dist/gpu/GpuLocalLightWorkAbi.js");
  assert.equal(localLightId(0xffffff, 1), 0x1ffffff);
  assert.throws(() => localLightId(0x1000000, 0), RangeError);
});

test("log slices assign near/far and beyond-far to bounded cells", async () => {
  const { localLightDepthSlice } = await import("../../.test-dist/gpu/GpuLocalLightWorkAbi.js");
  assert.equal(localLightDepthSlice(0, 1, 2 ** 23), 0);
  for (let slice = 1; slice < 23; slice++) {
    assert.equal(localLightDepthSlice(2 ** slice, 1, 2 ** 23), slice);
    assert.equal(localLightDepthSlice(2 ** slice * (1 - 1e-6), 1, 2 ** 23), slice - 1);
    assert.equal(localLightDepthSlice(2 ** slice * (1 + 1e-6), 1, 2 ** 23), slice);
  }
  assert.equal(localLightDepthSlice(2 ** 30, 1, 2 ** 23), 23);
});
