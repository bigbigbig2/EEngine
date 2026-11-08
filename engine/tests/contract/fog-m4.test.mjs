import assert from "node:assert/strict";
import test from "node:test";
import { SceneVolumetrics } from "../../.test-dist/scene/Scene.js";
const volume = () => ({
  density: 1,
  fade_distance: 0,
  particle_spec: { scattering: [0.1, 0.2, 0.3], extinction: [0.2, 0.3, 0.4], g: 0.3, radius: 0 },
  transform: { matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) }
});
test("fog mutations publish isolated RGB records including direct matrix/particle edits", () => {
  const media = new SceneVolumetrics(),
    v = volume();
  media.add(v);
  const first = media.snapshot();
  const version = media.version;
  v.transform.matrix[12] = 10;
  v.particle_spec.g = -0.3;
  v.particle_spec.extinction[0] = 0.5;
  const next = media.snapshot();
  assert.ok(next.revision > version);
  assert.equal(first.volumes[0].transform.matrix[12], 0);
  assert.equal(first.volumes[0].particle_spec.g, 0.3);
  assert.equal(next.volumes[0].transform.matrix[12], 10);
  assert.equal(media.version, next.revision);
  assert.equal(media.remove(v), true);
  assert.equal(media.enabled, false);
  assert.equal(media.snapshot().volumes.length, 0);
});
test("fog invalid mutations and capacity do not silently lose media", () => {
  const media = new SceneVolumetrics();
  assert.throws(() => media.configureHeight({ extinction: [0, 0, 0] }), /coefficients/);
  assert.throws(() => media.configureHeight({ maxDistance: Infinity }), /profile/);
  assert.throws(() => media.configureHeight({ g: 1 }), /g/);
  const v = volume();
  v.transform.matrix[0] = 0;
  assert.throws(() => media.add(v), /invertible/);
  assert.equal(media.volumes.length, 0);
  for (let i = 0; i < 256; i++) {
    media.add(volume());
  }
  assert.throws(() => media.add(volume()), /256/);
  assert.equal(media.volumes.length, 256);
  const existing = media.volumes[0];
  assert.throws(() => media.update(existing, { density: -1 }), /density/);
  assert.equal(existing.density, 1);
  media.update(existing, { density: 0.5 });
  assert.equal(media.snapshot().volumes[0].density, 0.5);
});
test("height fog settings validate RGB energy and retain immutable snapshot", () => {
  const media = new SceneVolumetrics();
  media.configureHeight({
    enabled: true,
    scattering: [0.001, 0.002, 0.003],
    extinction: [0.002, 0.003, 0.004],
    heightFalloff: 0
  });
  const first = media.snapshot();
  assert.equal(media.enabled, true);
  media.configureHeight({ baseHeight: 50 });
  assert.equal(first.height.baseHeight, 0);
  assert.equal(media.heightFog.baseHeight, 50);
  assert.ok(Object.isFrozen(first.height.scattering));
  assert.throws(() => media.configureHeight({ scattering: [-0.1, 0, 0] }), /coefficients/);
});
