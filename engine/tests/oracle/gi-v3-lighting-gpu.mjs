import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";
import { GPUDatabase } from "../../.test-dist/gpu/GPUDatabase.js";
import { SceneLights } from "../../.test-dist/scene/Scene.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { GiVoxelWorld } from "../../.test-dist/render/gi/v3/GiVoxelWorld.js";
import { GiWorldLighting } from "../../.test-dist/render/gi/v3/GiWorldLighting.js";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { GI_WORLD_STORE_ABI as STORE } from "../../.test-dist/render/gi/v3/GiV3Abi.js";
import { countGiEncoding } from "./reference/gi-v3-encoding.mjs";
import {
  writeSyntheticWorld,
  readWords,
  rgb9e5Unpack,
  syntheticVsm
} from "./reference/gi-world-synthetic.mjs";

const SETTINGS = {
  levels: 1,
  logicalBricksPerAxis: 2,
  baseVoxelSize: 0.25,
  brickCapacity: 16,
  pendingBrickCapacity: 4,
  // One frame's U = 8192 covers the entire pool: every voxel refreshes per frame.
  voxelCapacity: 8192,
  coldQueueCapacity: 1024,
  visibleQueueCapacity: 1024
};

const EMPTY_NEIGHBOURS = [
  [-1, 0, 0], [0, -1, 0], [-1, -1, 0], [0, 0, -1], [-1, 0, -1], [0, -1, -1], [-1, -1, -1]
].map((coord) => ({ level: 0, coord, status: "empty" }));

function floorWorld(albedo = [0.5, 0.5, 0.5]) {
  const voxels = [];
  for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) {
    voxels.push({ cell: x + 64 * z, albedo, normal: [0, 1, 0] });
  }
  return [{ level: 0, coord: [0, 0, 0], voxels }, ...EMPTY_NEIGHBOURS];
}

// Closed 6x6x6 shell (cells 1..6) around a 4^3 interior. Edge/corner cells use
// the inward diagonal so interior rays always see a front face.
function boxWorld(albedo, emissive) {
  const voxels = [];
  for (let z = 1; z <= 6; z++) for (let y = 1; y <= 6; y++) for (let x = 1; x <= 6; x++) {
    const normal = [x === 1 ? 1 : x === 6 ? -1 : 0, y === 1 ? 1 : y === 6 ? -1 : 0, z === 1 ? 1 : z === 6 ? -1 : 0];
    const length = Math.hypot(...normal);
    if (length === 0) continue;
    voxels.push({ cell: x + 8 * y + 64 * z, albedo, emissive, normal: normal.map((v) => v / length), flat: length === 1 });
  }
  return [{ level: 0, coord: [0, 0, 0], voxels }, ...EMPTY_NEIGHBOURS];
}

// IEEE half of a nonnegative value (round to nearest) and the value it encodes.
function halfBits(value) {
  if (value === 0) return 0;
  let exponent = Math.floor(Math.log2(value));
  let mantissa = Math.round((value / 2 ** exponent - 1) * 1024);
  if (mantissa === 1024) {
    exponent++;
    mantissa = 0;
  }
  return ((exponent + 15) << 10) | mantissa;
}
const halfValue = (bits) => 2 ** ((bits >> 10) - 15) * (1 + (bits & 1023) / 1024);

function faceValues(words, world, voxel) {
  const at = voxel * world.capacity.voxelWords;
  return Array.from({ length: world.capacity.profile.faces }, (_, i) => rgb9e5Unpack(words[at + STORE.voxel.faces + i]));
}

export async function runGiV3LightingGpu(device) {
  const graphics = new GraphicsContext(device);
  const ledger = new ResourceAccounting();
  const textures = [];
  let lights, world, physical;
  const owners = [];
  const retiredLights = [];
  const cleanup = [];
  const submit = async (encode) => {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    try {
      encode(command);
      command.finish();
      await command.gpuDone;
    } catch (error) {
      if (!command.closed) command.abort(error);
      throw error;
    }
  };
  const environment = (value) => {
    const texture = device.createTexture({
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    textures.push(texture);
    const half = halfBits(value);
    device.queue.writeTexture({ texture }, new Uint16Array([half, half, half, 0x3c00]), { bytesPerRow: 8 }, [1, 1]);
    return texture.createView();
  };
  const capture = (overrides) => ({
    lightEpoch: 1,
    environmentEpoch: 1,
    lights,
    environment: overrides.environment,
    sunDirection: [0, 1, 0],
    sunIrradiance: [0, 0, 0],
    retain: () => ({ valid: true, release() {} }),
    ...overrides
  });
  const lighting = async (overrides) => {
    const owner = await GiWorldLighting.create({ world, lighting: capture(overrides), accounting: ledger });
    owners.push(owner);
    return owner;
  };
  let serial = 1;
  const frames = async (owner, count, shadow) => {
    for (let i = 0; i < count; i++) {
      await submit((command) => owner.encode(command, { serial: serial++, shadow }));
    }
  };
  try {
    lights = new GPULightCollection(graphics, new SceneLights());
    await submit((command) => lights.build(command));
    world = await GiVoxelWorld.create(device, giV3Settings(SETTINGS), ledger);
    const sky = environment(1);
    const black = environment(0);

    // 0. GI world V4 brick radiance cache at physical radiance (Sponza D is 1e-4..5e-3):
    // above an open floor every gather ray sees L, the unsampled back hemisphere takes
    // the front mean, so the floor brick's entry is c00 = 0.282095 x 4 pi x L with sky
    // visibility 1 (first sampled frame records the scale, the next accumulates).
    writeSyntheticWorld(device, world, floorWorld());
    const dimRadiance = halfValue(halfBits(1e-4));
    const dimOwner = await lighting({ environment: environment(1e-4) });
    await frames(dimOwner, 6);
    const cacheWords = await readWords(device, world.cache);
    const cacheFloats = new Float32Array(cacheWords.buffer, cacheWords.byteOffset, cacheWords.length);
    const expectedC00 = 0.282095 * 4 * Math.PI * dimRadiance;
    const cacheResult = {
      c00: Array.from(cacheFloats.subarray(0, 3)),
      expected: expectedC00,
      sky: cacheFloats[12],
      frames: cacheWords[13]
    };
    assert.ok(cacheWords[13] >= 1 && cacheWords[14] !== 0, `the floor brick's cache entry resolves ${JSON.stringify(cacheResult)}`);
    cacheResult.c00.forEach((value) => assert.ok(Math.abs(value - expectedC00) <= 0.02 * expectedC00,
      `brick cache c00 at physical radiance ${JSON.stringify(cacheResult)}`));
    assert.ok(Math.abs(cacheResult.sky - 1) < 0.01, `open floor cache sky visibility ${cacheResult.sky}`);

    // 1. Constant environment above an open floor: the +Y face is exactly L_env.
    let indices = writeSyntheticWorld(device, world, floorWorld())[0];
    const open = await lighting({ environment: sky });
    await frames(open, 1);
    let words = await readWords(device, world.voxels);
    const first = indices.map((voxel) => faceValues(words, world, voxel));
    for (const faces of first) {
      faces[1].forEach((value) => assert.ok(Math.abs(value - 1) < 0.005, `open sky +Y face ${faces[1]}`));
    }
    await frames(open, 63);
    words = await readWords(device, world.voxels);
    const meanSide = indices.reduce((sum, voxel) => sum + faceValues(words, world, voxel)[0][0], 0) / indices.length;
    assert.ok(meanSide > 0.4 && meanSide < 0.6, `+X face integrates half the sky (${meanSide})`);
    const control = await readWords(device, world.control, 0, STORE.controlHeaderWords * 4);
    assert.ok(control[STORE.control.missSamples] > 0 && control[STORE.control.hitSamples] === 0, "open sky rays miss");
    assert.equal(control[STORE.control.faultUpdates], 0, "no rejected updates");

    // 2. Sun through the frame's VSM: lit, then fully shadowed resident pages.
    writeSyntheticWorld(device, world, floorWorld());
    const sun = await lighting({ environment: black, lightEpoch: 2, sunIrradiance: [3, 3, 3] });
    await frames(sun, 1);
    words = await readWords(device, world.voxels);
    const sunUp = faceValues(words, world, indices[0])[1][0];
    assert.ok(Math.abs(sunUp - 3 / Math.PI) < 0.01, `unshadowed sun E/pi ${sunUp}`);
    const lit = await syntheticVsm(device, 0);
    const shadowed = await syntheticVsm(device, 1);
    textures.push(lit.atlasTexture, shadowed.atlasTexture);
    cleanup.push(lit.destroy, shadowed.destroy);
    writeSyntheticWorld(device, world, floorWorld());
    await frames(sun, 1, lit.source);
    words = await readWords(device, world.voxels);
    const vsmLit = faceValues(words, world, indices[0])[1][0];
    writeSyntheticWorld(device, world, floorWorld());
    await frames(sun, 1, shadowed.source);
    words = await readWords(device, world.voxels);
    const vsmShadowed = faceValues(words, world, indices[0])[1][0];
    assert.ok(Math.abs(vsmLit - 3 / Math.PI) < 0.01, `resident lit VSM page ${vsmLit}`);
    assert.ok(vsmShadowed < 1e-4, `resident occluded VSM page ${vsmShadowed}`);

    // 3. Local lights: nearest four of six point lights, unshadowed.
    const positions = [[0.6, 1.0, 0.6], [1.4, 1.2, 1.4], [0.2, 1.6, 1.8], [1.9, 2.0, 0.1], [1.0, 3.5, 1.0], [1.0, 3.9, 1.0]];
    positions.forEach((position, i) => {
      lights.pointLights.set(i, {
        position,
        color: [1 + i, 2, 3],
        distance: 0,
        radius: 0,
        flags: 0,
        near_clip_distance: 0,
        shadow_id: 0
      });
    });
    await GPUDatabase.preparePipelines(graphics);
    await submit((command) => lights.database.update(command, true));
    writeSyntheticWorld(device, world, floorWorld());
    const local = await lighting({ environment: black, lightEpoch: 3 });
    await frames(local, 1);
    words = await readWords(device, world.voxels);
    let worst = 0;
    indices.forEach((voxel, i) => {
      const x = (i % 8 + 0.5) * 0.25;
      const z = (Math.floor(i / 8) + 0.5) * 0.25;
      const p = [x, 0.125, z];
      const contributions = positions.map((position, light) => {
        const d = position.map((v, axis) => v - p[axis]);
        const distance = Math.hypot(...d);
        const cosine = Math.max(0, d[1] / distance);
        return { distance, value: ((1 + light) * cosine) / (distance * distance) / Math.PI };
      }).sort((a, b) => a.distance - b.distance).slice(0, 4);
      const expected = contributions.reduce((sum, entry) => sum + entry.value, 0);
      const actual = faceValues(words, world, voxel)[1][0];
      worst = Math.max(worst, Math.abs(actual - expected) / expected);
    });
    assert.ok(worst < 0.01, `nearest four local lights match the CPU sum (worst ${worst})`);
    // Later tests use a light database without local lights.
    retiredLights.push(lights);
    lights = new GPULightCollection(graphics, new SceneLights());
    await submit((command) => lights.build(command));

    // 4. Pass and dispatch counts are independent of light count.
    const counts = [];
    for (const owner of [open, local]) {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      counts.push(countGiEncoding(command, () => owner.encode(command, { serial: serial++ })));
      command.finish();
      await command.gpuDone;
    }
    for (const count of counts) {
      assert.equal(count.passes, 4, "exactly four world passes");
      assert.equal(count.direct + count.indirect, 4, "exactly four dispatches");
    }

    // 5. Closed box: strict Jacobi, then multi-bounce energy L = Le / (1 - rho).
    const rho = 0.5;
    const box = boxWorld([rho, rho, rho], [1, 1, 1]);
    indices = writeSyntheticWorld(device, world, box)[0];
    const furnace = await lighting({ environment: sky, lightEpoch: 4 });
    const sorted = [...box[0].voxels].sort((a, b) => a.cell - b.cell);
    const flat = indices.filter((_, rank) => sorted[rank].flat);
    const along = (faces, voxel) => {
      const normal = sorted[indices.indexOf(voxel)].normal;
      let value = 0;
      for (let axis = 0; axis < 3; axis++) value += normal[axis] ** 2 * faces[axis][0];
      return value;
    };
    const mean = (values) => values.reduce((s, v) => s + v, 0) / values.length;
    const history = [];
    for (let frame = 1; frame <= 240; frame++) {
      await frames(furnace, 1);
      if (frame <= 2 || frame % 60 === 0) {
        words = await readWords(device, world.voxels);
        history.push({ frame, incident: mean(flat.map((voxel) => along(faceValues(words, world, voxel), voxel))) });
      }
    }
    assert.ok(Math.abs(history[0].incident - 1) < 0.02, `frame 1 reads only committed (zero) radiance: ${history[0].incident}`);
    assert.ok(history[1].incident > 1.2 && history[1].incident < 1.51, `frame 2 sees one more bounce: ${history[1].incident}`);
    const converged = history.at(-1).incident;
    assert.ok(converged > 1.5 * 1.05, "multi-bounce exceeds the single-bounce bound");
    assert.ok(Math.abs(converged - 1 / (1 - rho)) < 0.06 * (1 / (1 - rho)),
      `closed-box energy converges to Le/(1-rho) = ${1 / (1 - rho)}: ${converged}`);
    const boxControl = await readWords(device, world.control, 0, STORE.controlHeaderWords * 4);

    // 6. Epoch change restarts statistics in place.
    furnace.updateScalars(capture({ environment: sky, lightEpoch: 5 }));
    await frames(furnace, 1);
    words = await readWords(device, world.voxels);
    indices.forEach((voxel) => {
      const history = words[voxel * world.capacity.voxelWords + STORE.voxel.history];
      assert.equal(history & 0xffff, 1, "new epoch restarts the Welford sample count (and clears the pending change)");
    });

    // 7. Physical sky capture compiles, binds and stays finite.
    physical = new PhysicalEnvironmentRuntime(device);
    await physical.preparePipelines(false);
    writeSyntheticWorld(device, world, floorWorld());
    const sky2 = await lighting({
      environment: sky,
      lightEpoch: 6,
      physical: { parameters: physical.parameters, luts: physical.luts, ibl: null, clouds: null },
      sunDirection: [0, 0.8, 0.6]
    });
    await frames(sky2, 2);
    words = await readWords(device, world.voxels);
    const physicalUp = faceValues(words, world, indices[0])[1];
    assert.ok(physicalUp.every(Number.isFinite), "physical sky face finite");

    for (const owner of owners) await owner.retire();
    await world.retire();
    world = undefined;
    await device.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ledger.snapshot().totalBytes, 0, "world and lighting accounting return to zero");

    // 8. Real secondary device loss tears every owner down.
    const adapter = await navigator.gpu.requestAdapter();
    const lostDevice = await adapter.requestDevice({ requiredLimits: { maxStorageBuffersPerShaderStage: 16 } });
    const lostGraphics = new GraphicsContext(lostDevice);
    const lossLedger = new ResourceAccounting();
    const lossLights = new GPULightCollection(lostGraphics, new SceneLights());
    const lossCommand = GPUCommandContext.create(lostGraphics, "Renderer/visibility-frame");
    lossLights.build(lossCommand);
    lossCommand.finish();
    await lossCommand.gpuDone;
    const lossWorld = await GiVoxelWorld.create(lostDevice, giV3Settings(SETTINGS), lossLedger);
    const lossSky = lostDevice.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    await GiWorldLighting.create({
      world: lossWorld,
      lighting: { ...capture({ environment: lossSky.createView() }), lights: lossLights },
      accounting: lossLedger
    });
    assert.ok(lossLedger.snapshot().totalBytes > 0);
    lostDevice.destroy();
    await lostDevice.lost;
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(lossLedger.snapshot().totalBytes, 0, "device loss destroys world and lighting owners");

    return {
      scope: "W4a world lighting on synthetic stores: four fixed passes, Jacobi, energy, sun/VSM, local lights",
      openSky: { up: first[0][1][0], side: meanSide },
      brickCache: cacheResult,
      sun: { unshadowed: sunUp, vsmLit, vsmShadowed },
      localLights: { worstRelativeError: worst },
      encoding: counts,
      furnace: { history, expected: 1 / (1 - rho), control: Array.from(boxControl.slice(16, 24)) },
      physicalUp
    };
  } finally {
    for (const owner of owners) await owner.retire();
    await world?.retire();
    physical?.destroy?.();
    lights?.destroy();
    for (const retired of retiredLights) retired.destroy();
    for (const release of cleanup) release();
    for (const texture of textures) texture.destroy();
  }
}
