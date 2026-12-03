import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCanopyShadeField,
  computeWickedGrassDensityRgba,
  computeWickedPropPlacements,
  generateWickedTerrainField,
  WickedPerlinNoise,
  wickedVoronoiCompute
} from "../integrated/procedural-forest/wicked-terrain-port.mjs";

test("WickedPerlinNoise and wickedVoronoiCompute are deterministic across identical seeds", () => {
  const p1 = new WickedPerlinNoise(3926);
  const p2 = new WickedPerlinNoise(3926);
  for (let i = 0; i < 20; i++) {
    const x = i * 0.37 - 3.1;
    const z = i * 0.53 + 1.4;
    assert.equal(p1.compute(x, 0, z, 6), p2.compute(x, 0, z, 6));
  }
  const v1 = wickedVoronoiCompute(2.41, -1.73, 3926);
  const v2 = wickedVoronoiCompute(2.41, -1.73, 3926);
  assert.deepEqual(v1, v2);
  assert.ok(v1.distance >= 0 && v1.distance <= 1.5);
});

test("WickedEngine spline carving cleanly suppresses props and meadow grass on the trail centerline", () => {
  const terrain = generateWickedTerrainField({
    originX: -80,
    originZ: -80,
    sizeX: 160,
    sizeZ: 160,
    gridRes: 65,
    seed: 3926,
    splines: [
      {
        name: "forest_trail",
        kind: "trail",
        halfWidthMeters: 5.0,
        terrainPushdown: 0.25,
        terrainTextureFalloff: 0.45,
        controlPoints: [
          [-70, 0],
          [-25, 8],
          [20, -6],
          [70, 4]
        ]
      }
    ]
  });

  const midTrail = terrain.splines[0].sampleAtFraction(0.5);
  const exactMid = terrain.splines[0].query(midTrail.x, midTrail.z);
  assert.ok(exactMid.blend > 0.999, `Expected exact spline centerline blend > 0.999, got ${exactMid.blend}`);
  const surfMid = terrain.sampleSurface(midTrail.x, midTrail.z);
  assert.ok(surfMid.trailBlend > 0.85, `Expected grid-interpolated trail centerline blend > 0.85, got ${surfMid.trailBlend}`);

  const placements = computeWickedPropPlacements(terrain, [
    {
      name: "mature_grove",
      kind: "mature_tree",
      species: ["pine_01", "silver_fir_01"],
      seed: 701,
      density: 64,
      region: 0,
      regionPower: 0.85,
      clumping: 0.65,
      clumpSpacing: 28,
      minSpacing: 3.5,
      chanceThreshold: 0.38
    }
  ]);

  assert.ok(placements.length > 40, `Expected substantial grove placements, got ${placements.length}`);

  // Zero trees may land inside the trail centerline corridor
  for (const p of placements) {
    const s = terrain.sampleSurface(p.x, p.z);
    assert.ok(s.trailBlend < 0.55, `Tree at (${p.x.toFixed(1)}, ${p.z.toFixed(1)}) violated trail exclusion: ${s.trailBlend}`);
  }

  // Channel B pow8 grass density must be suppressed to 0 at trail centerline and strong in open meadow
  const shade = buildCanopyShadeField(terrain, placements);
  const density = computeWickedGrassDensityRgba({
    width: 64,
    height: 64,
    originX: terrain.originX,
    originZ: terrain.originZ,
    sizeX: terrain.sizeX,
    sizeZ: terrain.sizeZ,
    gridRes: terrain.gridRes,
    heights: terrain.heights,
    regions: terrain.regions,
    splineTrail: terrain.splineTrail,
    splineBrook: terrain.splineBrook,
    canopyShade: shade
  });
  const px = Math.round(((midTrail.x - terrain.originX) / terrain.sizeX) * 63);
  const py = Math.round(((midTrail.z - terrain.originZ) / terrain.sizeZ) * 63);
  const trailGrassR = density[(py * 64 + px) * 4];
  assert.equal(trailGrassR, 0, `Trail centerline tall grass must be 0, got ${trailGrassR}`);

  let nonZeroMeadow = 0;
  for (let i = 0; i < 64 * 64; i++) {
    if (density[i * 4] > 80) nonZeroMeadow++;
  }
  assert.ok(nonZeroMeadow > 400, `Expected lush meadow coverage, got ${nonZeroMeadow} pixels`);
});
