import assert from "node:assert/strict";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { summarizeCosts } from "./costs.mjs";

// Fixed original-material image regions at the declared near-barrel camera.
// Contacts and open-floor controls are not selected by AO intensity.
const regions = {
  largeBarrelFoot: [650, 262, 748, 287],
  smallBarrelFoot: [907, 238, 966, 259],
  wallFloor: [450, 264, 520, 285],
  openFloor: [650, 355, 748, 400]
};

export async function runUnit2ContactChecks({ page, configure, capture, settle, record, camera, output, gpuState }) {
  record.contactRegions = regions;
  record.matrix = [];
  const modes = ["all", "diffuse-only", "base-specular-only", "coat-only", "direct-only", "emissive-only"];
  for (const vsm of [false, true]) {
    await page.evaluate((enabled) => { window.__aoProbe.renderer.shadowVisibilityEnabled = enabled; }, vsm);
    for (const ao of [false, true]) {
      const prefix = `vsm-${Number(vsm)}-ao-${Number(ao)}`;
      for (const mode of modes) {
        await configure(ao, false, mode);
        await capture(`${prefix}-${mode}`, mode === "all" || mode === "direct-only");
      }
      await configure(ao, false);
      await capture(`${prefix}-all-repeat`);
      const repeat = await page.evaluate(p => window.__aoProbe.difference(`${p}-all-repeat`, `${p}-all`), prefix);
      assert.ok(repeat.every(r => r.maxStableWinnerAbsolute === 0), `${prefix}: unstable same-receiver HDR`);
      const sum = await page.evaluate(p => window.__aoProbe.lobeSum(p), prefix);
      record.matrix.push({ vsm, ao, prefix, repeat, sum });
      await writeFile(resolve(output, "contact-progress.json"), JSON.stringify(record, null, 2));
    }
    const off = `vsm-${Number(vsm)}-ao-0`, on = `vsm-${Number(vsm)}-ao-1`;
    const observations = {};
    for (const [name, box] of Object.entries(regions)) {
      observations[name] = {};
      for (const mode of ["all", "direct-only", "diffuse-only", "base-specular-only"]) {
        observations[name][mode] = await page.evaluate(({ on, off, mode, box }) =>
          window.__aoProbe.region(`${on}-${mode}`, box, `${off}-${mode}`), { on, off, mode, box });
      }
    }
    record.matrix.push({ vsm, localObservations: observations });
    await writeFile(resolve(output, "contact-progress.json"), JSON.stringify(record, null, 2));
    for (const [region, values] of Object.entries(observations)) {
      assert.ok(values["direct-only"].relativeDarkening >= -1e-5, `${region}: screen AO lifted material direct micro visibility`);
    }
    assert.ok(Math.abs(observations.openFloor.all.relativeDarkening) < .001, "open-floor control was globally darkened");
    // Local final-HDR contrast, not a full-screen nonzero-delta check. These
    // fixture-specific minima are modest and do not claim AO-debug darkness.
    for (const [region, minimum] of [["largeBarrelFoot", .01], ["smallBarrelFoot", .005], ["wallFloor", .01]]) {
      assert.ok(observations[region].all.relativeDarkening >= minimum,
        `${region}/VSM=${vsm}: final contact contrast target ${minimum} not met: ${observations[region].all.relativeDarkening}`);
    }
    // Emission remains outside the new per-light visibility path.
    const emission = await page.evaluate(({ on, off }) => window.__aoProbe.difference(`${on}-emissive-only`, `${off}-emissive-only`), { on, off });
    assert.ok(emission.every(r => r.maxStableWinnerAbsolute === 0), "AO changed emission");
    for (const ao of [false, true]) {
      await configure(ao, true);
      await capture(`vsm-${Number(vsm)}-sssr-ao-${Number(ao)}`, true, "reflected");
    }
  }
  record.temporal = [];
  await configure(true, true, "all", true);
  await capture("temporal-warm", true, "fsr");
  for (let step = 1; step <= 6; step++) {
    await page.evaluate(({ camera, step }) => {
      window.rendererDevTools.setCamera([camera[0] + step * .035, camera[1], camera[2]], camera.slice(3), false);
    }, { camera, step });
    await settle(3);
    await capture(`motion-${step}`, step === 6, "fsr");
    const evidence = await page.evaluate(() => window.__aoProbe.renderer.temporalHistoryEvidence());
    assert.equal(evidence.reconstruction, "fsr3");
    assert.equal(evidence.color.readValid, true);
    if (record.temporal.length) {
      const prior = record.temporal.at(-1);
      assert.equal(evidence.color.revision, prior.color.revision, "ordinary motion reset color history");
      assert.equal(evidence.fsr3Generation, prior.fsr3Generation, "ordinary motion recreated FSR3");
      assert.ok(evidence.jitter.committedFrame > prior.jitter.committedFrame, "motion did not advance reconstruction");
    }
    record.temporal.push(evidence);
  }
  await page.evaluate((camera) => window.rendererDevTools.setCamera(camera.slice(0, 3), camera.slice(3), true), camera);
  await configure(true, true, "all", true);
  await capture("temporal-return", true, "fsr");
  await settle(64);
  await capture("temporal-static-1", false, "fsr");
  await settle(8);
  await capture("temporal-static-2", false, "fsr");
  record.temporalStatic = await page.evaluate(() => window.__aoProbe.difference("temporal-static-2", "temporal-static-1"));
  // Locked-camera, warmed actual RCAS HDR: bound brightness pumping and
  // reconstruction noise in every screen region, not only finite/nonzero.
  for (const region of record.temporalStatic) {
    assert.ok(Math.abs(region.relativeMeanDrift) <= .0025, `static brightness pumping in region ${region.region}`);
    assert.ok(region.relativeRms <= .01, `static reconstruction noise in region ${region.region}: ${region.relativeRms}`);
  }
  for (const [ao, temporal] of [[false, true], [true, true], [true, false], [true, true]]) {
    await configure(ao, true, "all", temporal);
    await capture(`switch-ao-${Number(ao)}-fsr-${Number(temporal)}`, true, temporal ? "fsr" : "reflected");
    const evidence = await page.evaluate(() => window.__aoProbe.renderer.temporalHistoryEvidence());
    assert.equal(evidence.reconstruction, temporal ? "fsr3" : "off");
    assert.equal(evidence.color.valid, temporal);
    record.temporal.push(evidence);
  }
  const visibility = await page.evaluate(() => {
    const { renderer } = window.__aoProbe;
    return { settings: renderer.ambientOcclusionSettings, sssr: renderer.screenSpaceReflectionsSettings,
      geometry: window.dungeonDemo.report().load, globalIllumination: renderer.globalIlluminationSettings };
  });
  record.finalState = visibility;
  record.costs = [];
  for (const ao of [false, true]) {
    await configure(ao, true, "all", true);
    await settle(80);
    const before = gpuState();
    await page.evaluate(() => window.rendererDevTools.beginCapture({ frames: 48, warmup: 8, timestampEveryAttempts: 1 }));
    await page.waitForFunction(() => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state), null, { timeout: 180000 });
    const document = await page.evaluate(() => window.rendererDevTools.capture());
    await page.evaluate(() => window.rendererDevTools.releaseCapture());
    assert.equal(document.capture.state, "finalized");
    const cost = { ao, gpuBefore: before, gpuAfter: gpuState(), stages: summarizeCosts(document, true) };
    record.costs.push(cost);
    await writeFile(resolve(output, `cost-ao-${Number(ao)}.json`), JSON.stringify({ ...cost, document }, null, 2));
  }
  await configure(true, true, "all", true);
  await writeFile(resolve(output, "contact-progress.json"), JSON.stringify(record, null, 2));
}
