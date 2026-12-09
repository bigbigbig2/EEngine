// Render diagnostics v3 D2: the sun-shadow probe must be the production sun-shadow pass with only its output
// and entry point replaced, and every ECP channel must be described in the product catalog.
import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  SUN_SHADOW_PROBE_FLAGS,
  opaqueDeferredSunShadowProbeWgsl,
  opaqueDeferredSunShadowWgsl
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { ECP_AOV_CHANNELS, ECP_PRODUCT_CATALOG } from "../../.test-dist/devtools/EcpAuditReadback.js";

const ENTRY = "@compute @workgroup_size(8, 8)\nfn main(";
const PROD_OUT = "@group(0) @binding(3) var sun_shadow_out: texture_storage_2d<rgba8unorm, write>;";
const PROBE_OUT = "@group(0) @binding(3) var<storage, read_write> probe_out: array<vec4u>;";

test("probe prelude is byte-identical to the production sun-shadow prelude for every profile", () => {
  for (const filter of ["point", "stable-pcf", "soft-pcss"]) {
    for (const bendSss of [false, true]) {
      const prod = opaqueDeferredSunShadowWgsl(filter, bendSss);
      const probe = opaqueDeferredSunShadowProbeWgsl(filter, bendSss);
      const prodPrelude = prod.slice(0, prod.indexOf(ENTRY)).replace(PROD_OUT, PROBE_OUT);
      assert.ok(probe.startsWith(prodPrelude), `${filter}/${bendSss}: probe must start with the production prelude verbatim`);
      assert.equal(probe.split(ENTRY).length, 2, "exactly one entry point");
      assert.doesNotMatch(probe, /sun_shadow_out/);
      assert.match(probe, /vsm_sample_directional\(position, sun_face, incident, pixel\)/);
      assert.match(probe, /vsm_sample_point\(query, light\.xy, reference, plane_gradient\)/);
      assert.match(probe, /vsm_clip_transition_weight\(distance, query\.level\)/, "point-mode counterfactual mirrors the transition blend");
      assert.equal(/bend_sss_mask/.test(probe), bendSss);
      // WGSL reserved words only surface in a real compile (domains/shading.md); keep them out of probe locals.
      assert.doesNotMatch(probe.slice(probe.indexOf(ENTRY)), /\b(let|var) (filter|self|meta|target|layout|active)\b/);
    }
  }
});

test("probe status word fields do not overlap and fit u32", () => {
  const F = SUN_SHADOW_PROBE_FLAGS;
  const fields = [
    [F.statusMask, 0],
    [F.levelMask, F.levelShift],
    [F.mipMask, F.mipShift],
    [F.selectedMask, F.selectedShift]
  ].map(([mask, shift]) => (mask << shift) >>> 0);
  const bits = [F.receivesShadow, F.vsmActive, F.evaluated, F.transitionBlend].map((b) => b >>> 0);
  const all = [...fields, ...bits];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) assert.equal(all[i] & all[j], 0, `fields ${i}/${j} overlap`);
  assert.ok(F.statusNotQueried <= F.statusMask && F.statusNotQueried > 6, "not-queried is outside VSM_QUERY_* 0..6");
});

test("every ECP channel has a complete product descriptor and the catalog has no orphan entries", () => {
  assert.deepEqual(Object.keys(ECP_PRODUCT_CATALOG).sort(), [...ECP_AOV_CHANNELS].sort());
  for (const channel of ECP_AOV_CHANNELS) {
    const d = ECP_PRODUCT_CATALOG[channel];
    assert.equal(d.channel, channel);
    for (const key of ["owner", "producer", "components", "units", "invalid", "resolution"]) {
      assert.ok(typeof d[key] === "string" && d[key].length > 0, `${channel}.${key}`);
    }
    assert.equal(typeof d.alteredWorkload, "boolean", `${channel}.alteredWorkload`);
  }
  assert.equal(ECP_PRODUCT_CATALOG.ao.alteredWorkload, true, "AO capture renders a frame and must say so");
});
