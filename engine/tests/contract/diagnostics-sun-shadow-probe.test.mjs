import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { ECP_AOV_CHANNELS, ECP_PRODUCT_CATALOG } from "../../.test-dist/devtools/EcpAuditReadback.js";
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
