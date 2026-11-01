import assert from "node:assert/strict";
import test from "node:test";
import { DungeonFramePacing } from "../integrated/dungeon-warkarma-texture-compression/frame-pacing.ts";
import { createTextureQualityReader } from "../integrated/dungeon-warkarma-texture-compression/texture-quality.ts";

function harness(mode) {
  const interactions = [],
    attempts = [];
  let admitted = true,
    camera = 0;
  const pacing = new DungeonFramePacing(
    mode,
    (delta) => {
      interactions.push(delta);
      camera++;
    },
    (now, delta, source) => {
      attempts.push({ now, delta, source, camera, admitted });
      if (admitted) pacing.submitted(now);
      return admitted;
    }
  );
  return {
    pacing,
    interactions,
    attempts,
    admit(value) {
      admitted = value;
    }
  };
}

for (const mode of ["interactive", "max-throughput"]) {
  test(`${mode}: async submit advances the real clock and consumes a paused step exactly once`, () => {
    const h = harness(mode);
    h.pacing.setPaused(true);
    h.admit(false);
    h.pacing.step();
    h.pacing.raf(16);
    h.pacing.ready(17);
    assert.equal(h.pacing.submittedFrames, 0);
    assert.equal(h.interactions.length, 1);
    h.pacing.submitted(30);
    h.pacing.ready(31);
    h.pacing.raf(32);
    assert.equal(h.pacing.submittedFrames, 1);
    assert.equal(h.attempts.length, 2);
    h.pacing.setPaused(false);
    h.pacing.raf(48);
    h.pacing.submitted(55);
    h.pacing.raf(64);
    assert.equal(h.attempts.at(-1).delta, 0.009);
    h.pacing.dispose();
    h.pacing.submitted(65);
    assert.equal(h.pacing.submittedFrames, 2);
  });
}

for (const mode of ["interactive", "max-throughput"]) {
  test(`${mode}: completion retries never tick camera and deferred time accumulates`, () => {
    const h = harness(mode);
    h.pacing.raf(0);
    h.admit(false);
    h.pacing.raf(16);
    h.pacing.ready(17);
    h.admit(true);
    h.pacing.ready(20);
    assert.equal(h.interactions.length, 2);
    assert.equal(h.attempts.at(-1).camera, 2);
    assert.equal(h.attempts.at(-1).source, "ready");
    assert.equal(h.attempts.at(-1).delta, 0.02);
    h.pacing.raf(32);
    assert.equal(h.attempts.at(-1).delta, 0.012);
    assert.equal(h.pacing.interactionTicks, 3);
    assert.equal(h.pacing.submittedFrames, 3);
    h.pacing.dispose();
  });

  test(`${mode}: a deferred single step consumes input once; hidden/disposed callbacks do no work`, () => {
    const h = harness(mode);
    h.pacing.setPaused(true);
    h.pacing.raf(0);
    assert.equal(h.interactions.length, 0);
    h.pacing.step();
    h.admit(false);
    h.pacing.raf(16);
    h.pacing.ready(17);
    h.pacing.raf(32);
    assert.equal(h.interactions.length, 1);
    h.admit(true);
    h.pacing.raf(48);
    h.pacing.ready(49);
    h.pacing.raf(64);
    assert.equal(h.pacing.submittedFrames, 1);
    assert.equal(h.interactions.length, 1);
    h.pacing.setPaused(false);
    h.pacing.setVisible(false);
    h.pacing.raf(1000);
    h.pacing.ready(1001);
    assert.equal(h.interactions.length, 1);
    h.pacing.setVisible(true);
    h.pacing.ready(2000);
    h.pacing.raf(2016);
    assert.equal(h.interactions.at(-1), 1 / 60);
    assert.equal(h.attempts.at(-1).delta, 1 / 60);
    h.pacing.raf(5000);
    assert.equal(h.interactions.at(-1), 0.1);
    assert.equal(h.attempts.at(-1).delta, 0.1);
    h.pacing.dispose();
    const count = h.attempts.length;
    h.pacing.raf(5016);
    h.pacing.ready(5017);
    assert.equal(h.attempts.length, count);
  });
}

test("interactive completion only retries a deferred RAF; repeated or stale wakeups cannot submit", () => {
  const h = harness("interactive");
  h.pacing.ready(0);
  h.pacing.raf(1);
  h.pacing.ready(2);
  assert.equal(h.attempts.length, 1);
  h.admit(false);
  h.pacing.raf(17);
  h.pacing.setVisible(false);
  h.admit(true);
  h.pacing.ready(18);
  h.pacing.setVisible(true);
  h.pacing.ready(19);
  assert.equal(h.attempts.length, 2);
  h.pacing.raf(33);
  assert.equal(h.attempts.at(-1).delta, 1 / 60);
  h.pacing.ready(34);
  h.pacing.ready(35);
  assert.equal(h.attempts.length, 3);
  assert.equal(h.pacing.interactionTicks, 3);
  h.pacing.dispose();
});

test("quality reads immutable published samples once, invalidates on publication and release", () => {
  let reads = 0;
  const texture = {
    image_source: {
      identity: "base-color-product",
      directory: {
        schemaVersion: 5,
        width: 4,
        height: 4,
        mipCount: 3,
        planes: [{ semantic: "color-rgb", target: "bc7-rgb", mips: "runtime" }]
      }
    }
  };
  const program = {
    get samples() {
      reads++;
      return [{ binding: { texture } }];
    }
  };
  const runtime = { appearancePrograms: [program] };
  const cache = createTextureQualityReader();
  const a = cache.read(runtime);
  assert.equal(a.productCount, 1);
  assert.equal(a.allFullMips, true);
  assert.equal(cache.read(runtime), a);
  assert.equal(reads, 1);
  const replacement = { appearancePrograms: [program] };
  assert.notEqual(cache.read(replacement), a);
  assert.equal(reads, 2);
  assert.equal(cache.read(undefined).textureLeafCount, 0);
  cache.read(replacement);
  cache.clear();
  cache.read(replacement);
  assert.equal(reads, 4);
});
