import {
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  createBeveledBoxPart,
  createCylinderPart,
  createLathePart,
  createSteelHBeamPart,
  createTubeSweepPart,
  finalizeProceduralGeometry,
  mergeProceduralParts,
  transformPart,
  type ProceduralPart,
  type Vec3Tuple
} from "../../../engine/src/index.ts";

export interface OutpostMaterialPalette {
  readonly asphalt: StandardMaterial;
  readonly concrete: StandardMaterial;
  readonly alloy: StandardMaterial;
  readonly paintedSteel: StandardMaterial;
  readonly corrugatedSteel: StandardMaterial;
  readonly emissiveAmber: StandardMaterial;
  readonly emissiveCyan: StandardMaterial;
  readonly emissiveWarm: StandardMaterial;
}

export interface OutpostBuildStats {
  readonly meshCount: number;
  readonly triangleCount: number;
  readonly lightCount: number;
  readonly nightLights: readonly PointLight[];
}

function addMergedGroup(
  scene: Scene,
  name: string,
  parts: readonly ProceduralPart[],
  material: StandardMaterial,
  castShadow = true
): number {
  if (parts.length === 0) {
    return 0;
  }
  const geometry = finalizeProceduralGeometry(name, parts);
  const mesh = Mesh.from(geometry, material);
  mesh.name = name;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  mesh.updateMatrices();
  scene.add(mesh);
  return geometry.getIndexCount() / 3;
}

/**
 * Builds the entire sci-fi/industrial forest outpost strictly from procedural CAD primitives
 * (beveled boxes, lathe silos/dishes, H-beam trusses, Catmull-Rom sagged cables & transfer pipes)
 * with zero external mesh files.
 */
export function buildProceduralOutpost(
  scene: Scene,
  padY: number,
  mats: OutpostMaterialPalette
): OutpostBuildStats {
  const concreteParts: ProceduralPart[] = [];
  const asphaltParts: ProceduralPart[] = [];
  const alloyDarkParts: ProceduralPart[] = [];
  const alloyLightParts: ProceduralPart[] = [];
  const paintAmberParts: ProceduralPart[] = [];
  const paintRedParts: ProceduralPart[] = [];
  const paintBlueParts: ProceduralPart[] = [];
  const paintOliveParts: ProceduralPart[] = [];
  const containerRedParts: ProceduralPart[] = [];
  const containerBlueParts: ProceduralPart[] = [];
  const containerOliveParts: ProceduralPart[] = [];
  const cableParts: ProceduralPart[] = [];
  const emissiveAmberParts: ProceduralPart[] = [];
  const emissiveCyanParts: ProceduralPart[] = [];
  const emissiveWarmParts: ProceduralPart[] = [];

  // ---------------------------------------------------------------------------
  // 1. Concrete Foundation Plinth, Wet Asphalt Helipad Apron & Perimeter Curbs
  // ---------------------------------------------------------------------------
  concreteParts.push(
    createBeveledBoxPart(29.0, 0.55, 25.0, 0.14, {
      anchor: "bottom",
      edgeWear: 0.25,
      uvScale: 0.35,
      transform: { position: [0, padY - 0.38, 0] }
    })
  );
  asphaltParts.push(
    createBeveledBoxPart(26.8, 0.18, 22.8, 0.06, {
      anchor: "bottom",
      edgeWear: 0.15,
      uvScale: 0.33,
      transform: { position: [0, padY + 0.04, 0] }
    })
  );
  // Helipad octagonal/ring tactical marking curb at the center of the apron.
  const padTopY = padY + 0.22;
  const ringSegments = 12;
  const ringRadius = 5.6;
  for (let i = 0; i < ringSegments; i++) {
    const a0 = (i / ringSegments) * Math.PI * 2;
    const a1 = ((i + 0.72) / ringSegments) * Math.PI * 2;
    const am = (a0 + a1) * 0.5;
    const segLen = 2 * ringRadius * Math.sin((a1 - a0) * 0.5);
    paintAmberParts.push(
      createBeveledBoxPart(segLen, 0.045, 0.32, 0.012, {
        anchor: "bottom",
        edgeWear: 0.45,
        transform: {
          position: [Math.cos(am) * ringRadius - 1.2, padTopY - 0.01, Math.sin(am) * ringRadius + 1.5],
          rotation: [0, -am + Math.PI * 0.5, 0]
        }
      })
    );
  }
  // Helipad center "H" bars.
  const hCx = -1.2;
  const hCz = 1.5;
  paintAmberParts.push(
    createBeveledBoxPart(0.45, 0.04, 3.6, 0.01, { anchor: "bottom", transform: { position: [hCx - 1.2, padTopY - 0.01, hCz] } }),
    createBeveledBoxPart(0.45, 0.04, 3.6, 0.01, { anchor: "bottom", transform: { position: [hCx + 1.2, padTopY - 0.01, hCz] } }),
    createBeveledBoxPart(2.2, 0.04, 0.45, 0.01, { anchor: "bottom", transform: { position: [hCx, padTopY - 0.01, hCz] } })
  );

  // Concrete Jersey Barriers along southern entrance & perimeter corners.
  const addJerseyBarrier = (x: number, z: number, yaw: number): void => {
    concreteParts.push(
      createBeveledBoxPart(2.9, 0.34, 0.62, 0.04, {
        anchor: "bottom",
        edgeWear: 0.38,
        transform: { position: [x, padTopY, z], rotation: [0, yaw, 0] }
      }),
      createBeveledBoxPart(2.86, 0.56, 0.34, 0.045, {
        anchor: "bottom",
        edgeWear: 0.42,
        transform: { position: [x, padTopY + 0.28, z], rotation: [0, yaw, 0] }
      })
    );
    paintAmberParts.push(
      createBeveledBoxPart(0.55, 0.14, 0.36, 0.01, {
        anchor: "bottom",
        transform: { position: [x, padTopY + 0.64, z], rotation: [0, yaw, 0] }
      })
    );
  };
  addJerseyBarrier(-10.8, 10.6, 0.08);
  addJerseyBarrier(-7.3, 10.8, -0.04);
  addJerseyBarrier(5.8, 10.8, 0.05);
  addJerseyBarrier(9.4, 10.4, -0.14);
  addJerseyBarrier(-12.6, 6.2, Math.PI * 0.5 + 0.06);
  addJerseyBarrier(-12.6, 2.5, Math.PI * 0.5 - 0.04);

  // ---------------------------------------------------------------------------
  // 2. Modular Sci-Fi Research Habitat Bunker (North-West Quadrant)
  // ---------------------------------------------------------------------------
  const habX = -6.8;
  const habZ = -6.2;
  // Heavy poured concrete foundation plinth + entrance steps.
  concreteParts.push(
    createBeveledBoxPart(11.4, 0.72, 7.6, 0.08, {
      anchor: "bottom",
      edgeWear: 0.28,
      uvScale: 0.4,
      transform: { position: [habX, padTopY, habZ] }
    }),
    createBeveledBoxPart(2.8, 0.24, 1.4, 0.03, {
      anchor: "bottom",
      transform: { position: [habX + 1.8, padTopY, habZ + 4.2] }
    }),
    createBeveledBoxPart(2.8, 0.48, 0.85, 0.03, {
      anchor: "bottom",
      transform: { position: [habX + 1.8, padTopY, habZ + 3.92] }
    })
  );
  const habBaseY = padTopY + 0.72;
  // Main armored habitat hull (chamfered light alloy core + dark structural exoskeleton ribs).
  alloyLightParts.push(
    createBeveledBoxPart(10.2, 3.85, 6.4, 0.18, {
      anchor: "bottom",
      edgeWear: 0.44,
      uvScale: 0.45,
      transform: { position: [habX, habBaseY, habZ] }
    })
  );
  // Roof parapet cap & sloped observation brow.
  alloyDarkParts.push(
    createBeveledBoxPart(10.65, 0.36, 6.85, 0.07, {
      anchor: "bottom",
      edgeWear: 0.52,
      transform: { position: [habX, habBaseY + 3.72, habZ] }
    }),
    // Visor canopy shielding front viewport & airlock.
    createBeveledBoxPart(9.8, 0.24, 1.15, 0.05, {
      anchor: "bottom",
      edgeWear: 0.5,
      transform: { position: [habX, habBaseY + 3.18, habZ + 3.45], rotation: [0.22, 0, 0] }
    })
  );
  // 5 heavy exterior exo-ribs clamping the modular hull.
  for (let i = 0; i < 5; i++) {
    const rx = habX - 4.4 + i * 2.2;
    alloyDarkParts.push(
      createBeveledBoxPart(0.34, 4.12, 6.82, 0.045, {
        anchor: "bottom",
        edgeWear: 0.55,
        transform: { position: [rx, habBaseY - 0.05, habZ] }
      })
    );
  }
  // Recessed pressurized airlock bulkhead door + glowing status strip.
  alloyDarkParts.push(
    createBeveledBoxPart(2.25, 2.75, 0.48, 0.06, {
      anchor: "bottom",
      edgeWear: 0.52,
      transform: { position: [habX + 1.8, habBaseY, habZ + 3.15] }
    })
  );
  paintAmberParts.push(
    createBeveledBoxPart(1.65, 2.38, 0.32, 0.05, {
      anchor: "bottom",
      edgeWear: 0.48,
      transform: { position: [habX + 1.8, habBaseY + 0.12, habZ + 3.28] }
    })
  );
  // Warm illuminated interior observation window bay + louvers.
  alloyDarkParts.push(
    createBeveledBoxPart(4.5, 1.55, 0.42, 0.05, {
      anchor: "bottom",
      edgeWear: 0.5,
      transform: { position: [habX - 2.1, habBaseY + 1.45, habZ + 3.12] }
    })
  );
  emissiveWarmParts.push(
    createBeveledBoxPart(4.05, 1.12, 0.16, 0.02, {
      anchor: "bottom",
      edgeWear: 0,
      ambientOcclusion: 0,
      transform: { position: [habX - 2.1, habBaseY + 1.66, habZ + 3.24] }
    })
  );
  // Vertical window mullions breaking up the glowing interior glass.
  for (const mx of [-3.1, -2.1, -1.1]) {
    alloyDarkParts.push(
      createBeveledBoxPart(0.11, 1.32, 0.24, 0.015, {
        anchor: "bottom",
        transform: { position: [habX + mx, habBaseY + 1.56, habZ + 3.28] }
      })
    );
  }
  // Roof HVAC unit, exhaust stack & solar/sensor array.
  const habRoofY = habBaseY + 4.08;
  alloyLightParts.push(
    createBeveledBoxPart(2.6, 1.05, 2.1, 0.07, {
      anchor: "bottom",
      edgeWear: 0.45,
      transform: { position: [habX - 2.6, habRoofY, habZ - 0.6] }
    })
  );
  alloyDarkParts.push(
    createCylinderPart(0.28, 0.32, 1.4, 16, 0.02, {
      anchor: "bottom",
      transform: { position: [habX - 3.6, habRoofY, habZ + 0.8] }
    }),
    createBeveledBoxPart(3.8, 0.14, 1.8, 0.02, {
      anchor: "bottom",
      transform: { position: [habX + 2.1, habRoofY + 0.65, habZ - 0.5], rotation: [0.34, 0, 0] }
    }),
    createCylinderPart(0.08, 0.1, 0.72, 10, 0.01, {
      anchor: "bottom",
      transform: { position: [habX + 1.1, habRoofY, habZ - 0.5] }
    }),
    createCylinderPart(0.08, 0.1, 0.72, 10, 0.01, {
      anchor: "bottom",
      transform: { position: [habX + 3.1, habRoofY, habZ - 0.5] }
    })
  );

  // ---------------------------------------------------------------------------
  // 3. 14.5m Industrial Steel Relay & Communications Tower (North-East Hero)
  // ---------------------------------------------------------------------------
  const towX = 7.4;
  const towZ = -6.0;
  const towBaseHalf = 2.4;
  const towTopHalf = 1.45;
  const towDeckY = padTopY + 8.6;
  const towRoofY = towDeckY + 3.2;

  // 4 concrete footing pedestals.
  const legsBase: Vec3Tuple[] = [
    [towX - towBaseHalf, padTopY + 0.5, towZ - towBaseHalf],
    [towX + towBaseHalf, padTopY + 0.5, towZ - towBaseHalf],
    [towX + towBaseHalf, padTopY + 0.5, towZ + towBaseHalf],
    [towX - towBaseHalf, padTopY + 0.5, towZ + towBaseHalf]
  ];
  const legsTop: Vec3Tuple[] = [
    [towX - towTopHalf, towDeckY, towZ - towTopHalf],
    [towX + towTopHalf, towDeckY, towZ - towTopHalf],
    [towX + towTopHalf, towDeckY, towZ + towTopHalf],
    [towX - towTopHalf, towDeckY, towZ + towTopHalf]
  ];

  for (let i = 0; i < 4; i++) {
    const lb = legsBase[i]!;
    const lt = legsTop[i]!;
    concreteParts.push(
      createBeveledBoxPart(0.95, 0.7, 0.95, 0.06, {
        anchor: "bottom",
        transform: { position: [lb[0], padTopY, lb[2]] }
      })
    );
    // Main corner inclined steel H-beam column.
    alloyDarkParts.push(createSteelHBeamPart(lb, lt, 0.28, 0.20, 0.025, { edgeWear: 0.52 }));
  }

  // Horizontal girders and X-bracing across 2 structural bays.
  for (let bay = 0; bay < 2; bay++) {
    const t0 = bay * 0.5;
    const t1 = (bay + 1) * 0.5;
    const ring0 = legsBase.map((b, idx) => {
      const t = legsTop[idx]!;
      return [b[0] + (t[0] - b[0]) * t0, b[1] + (t[1] - b[1]) * t0, b[2] + (t[2] - b[2]) * t0] as Vec3Tuple;
    });
    const ring1 = legsBase.map((b, idx) => {
      const t = legsTop[idx]!;
      return [b[0] + (t[0] - b[0]) * t1, b[1] + (t[1] - b[1]) * t1, b[2] + (t[2] - b[2]) * t1] as Vec3Tuple;
    });
    for (let side = 0; side < 4; side++) {
      const next = (side + 1) % 4;
      alloyDarkParts.push(
        createSteelHBeamPart(ring1[side]!, ring1[next]!, 0.20, 0.14, 0.02, { edgeWear: 0.48 }),
        createSteelHBeamPart(ring0[side]!, ring1[next]!, 0.11, 0.09, 0.015, { edgeWear: 0.45 }),
        createSteelHBeamPart(ring0[next]!, ring1[side]!, 0.11, 0.09, 0.015, { edgeWear: 0.45 })
      );
    }
  }

  // Central telemetry core conduit rising up the middle of the truss with glowing cyan ring.
  alloyLightParts.push(
    createCylinderPart(0.42, 0.48, towDeckY - padTopY, 16, 0.02, {
      anchor: "bottom",
      transform: { position: [towX, padTopY, towZ] }
    })
  );
  emissiveCyanParts.push(
    createCylinderPart(0.49, 0.49, 0.36, 16, 0.01, {
      anchor: "bottom",
      edgeWear: 0,
      ambientOcclusion: 0,
      transform: { position: [towX, padTopY + 2.4, towZ] }
    }),
    createCylinderPart(0.49, 0.49, 0.36, 16, 0.01, {
      anchor: "bottom",
      edgeWear: 0,
      ambientOcclusion: 0,
      transform: { position: [towX, padTopY + 5.6, towZ] }
    })
  );

  // Cantilevered catwalk deck + guardrails + armored observation cabin.
  alloyDarkParts.push(
    createBeveledBoxPart(5.2, 0.28, 5.2, 0.05, {
      anchor: "bottom",
      edgeWear: 0.5,
      transform: { position: [towX, towDeckY, towZ] }
    })
  );
  // Safety perimeter catwalk railings.
  const railH = 1.05;
  const railSpan = 5.0;
  for (const side of [-1, 1] as const) {
    paintAmberParts.push(
      createBeveledBoxPart(railSpan, 0.05, 0.05, 0.01, {
        anchor: "bottom",
        transform: { position: [towX, towDeckY + 0.28 + railH, towZ + side * 2.5] }
      }),
      createBeveledBoxPart(0.05, 0.05, railSpan, 0.01, {
        anchor: "bottom",
        transform: { position: [towX + side * 2.5, towDeckY + 0.28 + railH, towZ] }
      }),
      createBeveledBoxPart(railSpan, 0.04, 0.04, 0.008, {
        anchor: "bottom",
        transform: { position: [towX, towDeckY + 0.28 + railH * 0.5, towZ + side * 2.5] }
      }),
      createBeveledBoxPart(0.04, 0.04, railSpan, 0.008, {
        anchor: "bottom",
        transform: { position: [towX + side * 2.5, towDeckY + 0.28 + railH * 0.5, towZ] }
      })
    );
  }
  for (let i = -2; i <= 2; i++) {
    const p = i * 1.25;
    for (const s of [-2.5, 2.5]) {
      alloyDarkParts.push(
        createBeveledBoxPart(0.06, railH, 0.06, 0.01, {
          anchor: "bottom",
          transform: { position: [towX + p, towDeckY + 0.28, towZ + s] }
        }),
        createBeveledBoxPart(0.06, railH, 0.06, 0.01, {
          anchor: "bottom",
          transform: { position: [towX + s, towDeckY + 0.28, towZ + p] }
        })
      );
    }
  }

  // Upper armored control cabin + wraparound glowing visor + deep-space parabolic dish.
  alloyLightParts.push(
    createBeveledBoxPart(3.5, 2.75, 3.5, 0.14, {
      anchor: "bottom",
      edgeWear: 0.45,
      transform: { position: [towX, towDeckY + 0.28, towZ] }
    })
  );
  alloyDarkParts.push(
    createBeveledBoxPart(3.95, 0.34, 3.95, 0.06, {
      anchor: "bottom",
      edgeWear: 0.52,
      transform: { position: [towX, towRoofY - 0.1, towZ] }
    })
  );
  emissiveWarmParts.push(
    createBeveledBoxPart(3.62, 0.72, 2.7, 0.02, {
      anchor: "bottom",
      edgeWear: 0,
      ambientOcclusion: 0,
      transform: { position: [towX, towDeckY + 1.55, towZ] }
    }),
    createBeveledBoxPart(2.7, 0.72, 3.62, 0.02, {
      anchor: "bottom",
      edgeWear: 0,
      ambientOcclusion: 0,
      transform: { position: [towX, towDeckY + 1.55, towZ] }
    })
  );

  // Parabolic radar dish sculpted with analytical Lathe profile!
  const dishProfile: [number, number][] = [
    [0.0, 0.0],
    [0.45, 0.04],
    [0.95, 0.16],
    [1.45, 0.38],
    [1.82, 0.66],
    [1.88, 0.62],
    [1.48, 0.30],
    [0.95, 0.09],
    [0.35, -0.05],
    [0.0, -0.08]
  ];
  alloyDarkParts.push(
    createCylinderPart(0.32, 0.44, 1.35, 16, 0.02, {
      anchor: "bottom",
      transform: { position: [towX, towRoofY + 0.24, towZ] }
    })
  );
  alloyLightParts.push(
    createLathePart(dishProfile, 28, {
      edgeWear: 0.4,
      transform: {
        position: [towX - 0.2, towRoofY + 1.75, towZ + 0.25],
        rotation: [0.95, -0.65, 0]
      }
    })
  );
  // Central feedhorn spike + aviation amber warning spire.
  alloyDarkParts.push(
    createCylinderPart(0.05, 0.09, 2.6, 12, 0.01, {
      anchor: "bottom",
      transform: { position: [towX + 1.25, towRoofY + 0.24, towZ - 1.2] }
    })
  );
  emissiveAmberParts.push(
    createCylinderPart(0.14, 0.14, 0.28, 12, 0.02, {
      anchor: "bottom",
      edgeWear: 0,
      ambientOcclusion: 0,
      transform: { position: [towX + 1.25, towRoofY + 2.86, towZ - 1.2] }
    })
  );

  // ---------------------------------------------------------------------------
  // 4. Pressurized Industrial Fuel Tank Farm & Transfer Pipes (East Side)
  // ---------------------------------------------------------------------------
  const tankProfile: [number, number][] = [
    [0.0, -2.0],
    [0.65, -1.96],
    [1.02, -1.72],
    [1.12, -1.40],
    [1.12, 1.40],
    [1.02, 1.72],
    [0.65, 1.96],
    [0.0, 2.0]
  ];
  for (let i = 0; i < 2; i++) {
    const tx = 10.2;
    const tz = 1.6 + i * 3.1;
    // Concrete saddles + horizontal pressurized Lathe tank + reinforcing straps.
    concreteParts.push(
      createBeveledBoxPart(0.55, 1.1, 1.95, 0.04, {
        anchor: "bottom",
        transform: { position: [tx - 1.05, padTopY, tz] }
      }),
      createBeveledBoxPart(0.55, 1.1, 1.95, 0.04, {
        anchor: "bottom",
        transform: { position: [tx + 1.05, padTopY, tz] }
      })
    );
    const targetArr = i === 0 ? paintAmberParts : paintOliveParts;
    targetArr.push(
      createLathePart(tankProfile, 24, {
        edgeWear: 0.42,
        uvScale: 0.6,
        transform: { position: [tx, padTopY + 1.82, tz], rotation: [0, 0, Math.PI * 0.5] }
      })
    );
    alloyDarkParts.push(
      createCylinderPart(1.16, 1.16, 0.14, 24, 0.01, {
        transform: { position: [tx - 1.05, padTopY + 1.82, tz], rotation: [0, 0, Math.PI * 0.5] }
      }),
      createCylinderPart(1.16, 1.16, 0.14, 24, 0.01, {
        transform: { position: [tx + 1.05, padTopY + 1.82, tz], rotation: [0, 0, Math.PI * 0.5] }
      })
    );
  }
  // Overhead industrial fuel manifold pipe linking tanks to relay tower base.
  alloyLightParts.push(
    createTubeSweepPart(
      [
        [10.2, padTopY + 2.95, 4.7],
        [10.2, padTopY + 3.45, 3.1],
        [10.2, padTopY + 3.45, 1.6],
        [9.6, padTopY + 3.35, -1.8],
        [8.4, padTopY + 2.6, -4.4],
        [7.7, padTopY + 1.2, -5.6]
      ],
      0.13,
      10,
      28,
      { edgeWear: 0.4 }
    )
  );

  // ---------------------------------------------------------------------------
  // 5. Corrugated Industrial Shipping Containers (West Cargo Bay)
  // ---------------------------------------------------------------------------
  const addContainer = (
    targetWall: ProceduralPart[],
    x: number,
    y: number,
    z: number,
    len: number,
    yaw: number
  ): void => {
    const h = 2.59;
    const w = 2.44;
    // Corrugated body
    targetWall.push(
      createBeveledBoxPart(len - 0.14, h - 0.14, w - 0.10, 0.04, {
        anchor: "bottom",
        edgeWear: 0.35,
        uvScale: 0.5,
        transform: { position: [x, y + 0.07, z], rotation: [0, yaw, 0] }
      })
    );
    // Heavy ISO perimeter frame rails + corner castings.
    const frameParts: ProceduralPart[] = [
      createBeveledBoxPart(len, 0.18, w, 0.03, { anchor: "bottom", transform: { position: [0, 0, 0] } }),
      createBeveledBoxPart(len, 0.18, w, 0.03, { anchor: "bottom", transform: { position: [0, h - 0.18, 0] } })
    ];
    for (const sx of [-1, 1] as const) {
      for (const sz of [-1, 1] as const) {
        frameParts.push(
          createBeveledBoxPart(0.22, h, 0.22, 0.025, {
            anchor: "bottom",
            edgeWear: 0.55,
            transform: { position: [sx * (len * 0.5 - 0.11), 0, sz * (w * 0.5 - 0.11)] }
          })
        );
      }
    }
    // End lock rods on front door face.
    for (const rodZ of [-0.62, -0.22, 0.22, 0.62]) {
      frameParts.push(
        createCylinderPart(0.026, 0.026, h - 0.36, 8, 0.005, {
          anchor: "bottom",
          transform: { position: [len * 0.5 + 0.03, 0.18, rodZ] }
        })
      );
    }
    const mergedFrame = transformPart(mergeProceduralParts(frameParts), {
      position: [x, y, z],
      rotation: [0, yaw, 0]
    });
    alloyDarkParts.push(mergedFrame);
  };

  addContainer(containerRedParts, -10.2, padTopY, 4.2, 6.06, Math.PI * 0.5 + 0.06);
  addContainer(containerBlueParts, -7.2, padTopY, 5.2, 6.06, Math.PI * 0.5 - 0.05);
  addContainer(containerOliveParts, -9.8, padTopY + 2.59, 4.4, 6.06, Math.PI * 0.5 + 0.14);

  // Industrial supply barrels near cargo bay.
  const barrelCoords: readonly [number, number, "red" | "blue" | "amber"][] = [
    [-4.9, 6.8, "blue"],
    [-4.1, 7.1, "red"],
    [-4.6, 7.6, "amber"],
    [8.2, 5.8, "red"],
    [8.9, 6.2, "blue"]
  ];
  for (const [bx, bz, col] of barrelCoords) {
    const target = col === "red" ? paintRedParts : col === "blue" ? paintBlueParts : paintAmberParts;
    target.push(
      createLathePart(
        [
          [0.0, 0.0],
          [0.29, 0.0],
          [0.30, 0.04],
          [0.30, 0.28],
          [0.32, 0.30],
          [0.30, 0.33],
          [0.30, 0.58],
          [0.32, 0.60],
          [0.30, 0.63],
          [0.30, 0.87],
          [0.29, 0.90],
          [0.0, 0.90]
        ],
        16,
        {
          edgeWear: 0.45,
          transform: { position: [bx, padTopY, bz] }
        }
      )
    );
  }

  // ---------------------------------------------------------------------------
  // 6. 11m Floodlight Mast, Helipad Beacons & Sagged Catmull-Rom Power Cables
  // ---------------------------------------------------------------------------
  const mastX = -11.5;
  const mastZ = -9.6;
  const mastH = 11.2;
  concreteParts.push(
    createBeveledBoxPart(1.1, 0.55, 1.1, 0.06, {
      anchor: "bottom",
      transform: { position: [mastX, padTopY, mastZ] }
    })
  );
  alloyDarkParts.push(
    createCylinderPart(0.14, 0.24, mastH, 12, 0.02, {
      anchor: "bottom",
      transform: { position: [mastX, padTopY + 0.5, mastZ] }
    }),
    createBeveledBoxPart(2.1, 0.22, 0.22, 0.03, {
      anchor: "bottom",
      transform: { position: [mastX, padTopY + mastH + 0.35, mastZ], rotation: [0, 0.72, 0] }
    }),
    createBeveledBoxPart(1.9, 0.48, 0.38, 0.04, {
      anchor: "bottom",
      transform: { position: [mastX + 0.15, padTopY + mastH + 0.55, mastZ + 0.15], rotation: [0.35, 0.72, 0] }
    })
  );
  emissiveWarmParts.push(
    createBeveledBoxPart(1.65, 0.30, 0.12, 0.01, {
      anchor: "bottom",
      edgeWear: 0,
      ambientOcclusion: 0,
      transform: { position: [mastX + 0.26, padTopY + mastH + 0.62, mastZ + 0.26], rotation: [0.35, 0.72, 0] }
    })
  );

  // Overhead sagged power cables connecting Light Mast -> Habitat -> Relay Tower.
  const addSaggedCable = (a: Vec3Tuple, b: Vec3Tuple, sag: number, radius = 0.038): void => {
    const pts: Vec3Tuple[] = [];
    const steps = 6;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const drop = 4 * t * (1 - t) * sag;
      pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t - drop, a[2] + (b[2] - a[2]) * t]);
    }
    cableParts.push(createTubeSweepPart(pts, radius, 6, 18, { edgeWear: 0.1 }));
  };
  addSaggedCable([mastX, padTopY + mastH + 0.1, mastZ], [habX - 4.4, habRoofY + 0.4, habZ - 2.6], 1.15);
  addSaggedCable([habX + 4.4, habRoofY + 0.35, habZ - 1.8], [towX - 1.6, towDeckY + 0.2, towZ - 1.2], 1.35);
  addSaggedCable([habX + 4.4, habRoofY + 0.2, habZ + 1.2], [towX - 1.6, towDeckY - 0.1, towZ + 1.2], 1.55);

  // Corner helipad beacon bollards + practical warm/amber local lights.
  const beaconCoords: readonly Vec3Tuple[] = [
    [-12.2, padTopY, 10.2],
    [12.2, padTopY, 10.2],
    [12.2, padTopY, -10.2],
    [-12.2, padTopY, -10.2]
  ];
  for (const [bx, by, bz] of beaconCoords) {
    alloyDarkParts.push(
      createCylinderPart(0.11, 0.14, 0.85, 10, 0.015, {
        anchor: "bottom",
        transform: { position: [bx, by, bz] }
      })
    );
    emissiveAmberParts.push(
      createCylinderPart(0.12, 0.12, 0.16, 10, 0.01, {
        anchor: "bottom",
        edgeWear: 0,
        ambientOcclusion: 0,
        transform: { position: [bx, by + 0.84, bz] }
      })
    );
  }

  // Local physical lights giving rich twilight / storm / night atmosphere.
  const nightLights: PointLight[] = [];
  const addLight = (
    name: string,
    pos: Vec3Tuple,
    color: readonly [number, number, number],
    intensity: number,
    range: number
  ): void => {
    const light = new PointLight();
    light.name = name;
    light.position.set(pos[0], pos[1], pos[2]);
    light.color.set(color[0], color[1], color[2], 1.0);
    light.intensity = intensity;
    light.distance = range;
    light.updateMatrices();
    scene.add(light);
    nightLights.push(light);
  };

  addLight("Outpost Floodlight Mast", [mastX + 1.4, padTopY + mastH - 0.3, mastZ + 1.4], [1.0, 0.90, 0.72], 240, 38);
  addLight("Habitat Window Glow", [habX - 2.0, habBaseY + 2.3, habZ + 4.4], [1.0, 0.72, 0.38], 42, 16);
  addLight("Relay Tower Cabin", [towX, towDeckY + 2.0, towZ + 2.6], [1.0, 0.76, 0.42], 65, 22);
  addLight("Relay Telemetry Core", [towX, padTopY + 3.2, towZ + 1.6], [0.22, 0.84, 1.0], 35, 14);

  const recolorParts = (parts: readonly ProceduralPart[], tint: Vec3Tuple): ProceduralPart[] => {
    for (const part of parts) {
      const c = part.colors;
      const step = part.colorChannels;
      for (let i = 0; i < c.length; i += step) {
        c[i] = c[i]! * tint[0];
        c[i + 1] = c[i + 1]! * tint[1];
        c[i + 2] = c[i + 2]! * tint[2];
      }
    }
    return [...parts];
  };

  let meshCount = 0;
  let triangleCount = 0;
  const commit = (name: string, parts: readonly ProceduralPart[], mat: StandardMaterial, castShadow = true): void => {
    if (parts.length === 0) {
      return;
    }
    triangleCount += addMergedGroup(scene, name, parts, mat, castShadow);
    meshCount++;
  };

  commit("outpost-concrete", concreteParts, mats.concrete);
  commit("outpost-asphalt", asphaltParts, mats.asphalt, false);
  commit(
    "outpost-alloy",
    [
      ...recolorParts(alloyDarkParts, [0.22, 0.24, 0.27]),
      ...recolorParts(alloyLightParts, [0.82, 0.85, 0.88]),
      ...recolorParts(cableParts, [0.14, 0.15, 0.16])
    ],
    mats.alloy
  );
  commit(
    "outpost-painted-steel",
    [
      ...recolorParts(paintAmberParts, [0.95, 0.56, 0.08]),
      ...recolorParts(paintRedParts, [0.62, 0.14, 0.11]),
      ...recolorParts(paintBlueParts, [0.16, 0.32, 0.52]),
      ...recolorParts(paintOliveParts, [0.22, 0.30, 0.19])
    ],
    mats.paintedSteel
  );
  commit(
    "outpost-containers",
    [
      ...recolorParts(containerRedParts, [0.58, 0.14, 0.10]),
      ...recolorParts(containerBlueParts, [0.15, 0.28, 0.46]),
      ...recolorParts(containerOliveParts, [0.22, 0.30, 0.18])
    ],
    mats.corrugatedSteel
  );
  commit("outpost-emissive-amber", emissiveAmberParts, mats.emissiveAmber, false);
  commit("outpost-emissive-cyan", emissiveCyanParts, mats.emissiveCyan, false);
  commit("outpost-emissive-warm", emissiveWarmParts, mats.emissiveWarm, false);

  return {
    meshCount,
    triangleCount,
    lightCount: nightLights.length,
    nightLights
  };
}
