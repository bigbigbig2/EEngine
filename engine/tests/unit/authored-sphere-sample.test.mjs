import test from "node:test";
import assert from "node:assert/strict";
import {
  sampleAuthoredSphere,
  finiteSphereSurfaceWindow,
  evaluateFiniteSphereSampleIncident,
  intersectFiniteSphereDeltaRay,
  evaluateFiniteSphereDeltaRayLe,
  spotConeAttenuation
} from "../../src/shaders/authored_sphere_sample.ts";
const near=(a,b,tol=1e-10)=>assert.ok(Math.abs(a-b)<=tol*Math.max(1,Math.abs(b)),`${a} != ${b}`);
const delta=(a,b)=>a.map((x,i)=>x-b[i]);
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
function surface(p,c,r,u){
  const s=sampleAuthoredSphere(p,c,r,u);assert.ok(s.valid&&!s.delta);
  near(Math.hypot(...delta(s.position,c)),r);
  near(Math.hypot(...s.direction),1);
  near(Math.hypot(...delta(s.position,p))**2,s.distanceSq);
  near(dot(delta(s.position,p),s.direction),Math.sqrt(s.distanceSq));
  return s;
}
test("outside full spherical cap includes center and tangent boundary; actual first hit and uniform PDF",()=>{
  const p=[0,0,0],c=[0,0,5],r=.18;
  const cap=(r/5)**2/(1+Math.sqrt(1-(r/5)**2));
  near(surface(p,c,r,[0,0]).distanceSq,(5-r)**2);
  near(surface(p,c,r,[1,0]).distanceSq,25-r*r,1e-7);
  for(const x of [0,.01,.5,.99,1])for(const y of [0,.125,.5,.9,1]){
    const s=surface(p,c,r,[x,y]);near(s.pdfOmega*2*Math.PI*cap,1);
    near(dot(s.direction,[0,0,1]),1-x*cap);
    assert.ok(dot(delta(s.position,c),s.direction)<=1e-8,"must be near sphere surface");
    assert.deepEqual(s,sampleAuthoredSphere(p,c,r,[x,y]),"both consumers replay exact same xi");
  }
});
test("inside samples the full sphere and selects positive far hit",()=>{
  for(const p of [[0,0,0],[0,0,.15]])for(const x of [0,.25,.5,.75,1]){
    const s=surface(p,[0,0,0],.18,[x,.1]);
    near(s.pdfOmega*4*Math.PI,1);
    assert.ok(dot(s.position,s.direction)>0);
  }
});
test("zero radius is discrete; invalid radius, xi, coincident delta and zero hit are rejected",()=>{
  const s=sampleAuthoredSphere([0,0,0],[0,3,0],0,[.5,.3]);
  assert.deepEqual(s,{position:[0,3,0],direction:[0,1,0],distanceSq:9,pdfOmega:0,valid:true,delta:true});
  for(const [p,c,r,u] of [[[0,0,0],[0,0,0],0,[0,0]],[[0,0,0],[0,0,1],-1,[0,0]],[[0,0,0],[0,0,1],1,[1.1,0]],[[0,0,1],[0,0,0],1,[1,0]]]){
    assert.equal(sampleAuthoredSphere(p,c,r,u).valid,false);
  }
  near(surface([0,0,1],[0,0,0],1,[0,0]).distanceSq,4);
});
test("off-axis and distant cap retain actual source endpoint",()=>{
  surface([3,1,-9],[-2,8,14],.18,[.77,.34]);
  const s=surface([0,0,-1e5],[0,0,0],.18,[.77,.34]);
  assert.ok(s.pdfOmega>1e9);
});

test("unified finite-radius sphere radiance and attenuation match between Delta ray-hit integral and Continuous solid-angle sampling across exterior, cutoff, interior, smooth, and spot regimes", () => {
  const norm = (v) => {
    const l = Math.hypot(...v);
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const basisFromAxis = (axis) => {
    const n = norm(axis);
    const sz = n[2] >= 0 ? 1 : -1;
    const a = -1 / (sz + n[2]);
    const b = n[0] * n[1] * a;
    const t = [1 + sz * n[0] * n[0] * a, sz * b, -sz * n[0]];
    const bt = [b, sz + n[1] * n[1] * a, -n[1]];
    return { n, t, bt };
  };
  // Deterministic 2D stratified midpoint quadrature for continuous solid-angle estimator
  // and independent spherical-coordinate quadrature for Delta ray-hit integral.
  function compareContinuousVsDelta({
    receiver,
    center,
    radius,
    intensity,
    cutoff,
    smoothM2,
    spot = null,
    brdfWeight
  }) {
    const offset = delta(center, receiver);
    const centerDist = Math.hypot(...offset);
    const nGrid = 96;
    let cont = [0, 0, 0];
    for (let ix = 0; ix < nGrid; ix++) {
      const ux = (ix + 0.5) / nGrid;
      for (let iy = 0; iy < nGrid; iy++) {
        const uy = (iy + 0.5) / nGrid;
        const s = sampleAuthoredSphere(receiver, center, radius, [ux, uy]);
        const inc = evaluateFiniteSphereSampleIncident(s, centerDist, intensity, radius, cutoff, smoothM2);
        const cone = spot
          ? spotConeAttenuation(spot.coneCos, spot.penumbraCos, -dot(s.direction, spot.dir))
          : 1.0;
        const w = s.valid ? brdfWeight(s.direction) * cone : 0.0;
        cont[0] += inc[0] * w;
        cont[1] += inc[1] * w;
        cont[2] += inc[2] * w;
      }
    }
    const invN = 1 / (nGrid * nGrid);
    cont = cont.map((v) => v * invN);

    // Independent Delta ray-hit integral over S^2 parameterized around the emitter axis
    const { n, t, bt } = basisFromAxis(centerDist > 0 ? offset : [0, 0, 1]);
    const inside = centerDist <= radius;
    const omcMax = inside
      ? 2.0
      : ((radius / centerDist) ** 2) / (1 + Math.sqrt(Math.max(0, 1 - (radius / centerDist) ** 2)));
    const nTheta = 128;
    const nPhi = 128;
    const dOmc = omcMax / nTheta;
    const dPhi = (2 * Math.PI) / nPhi;
    const dOmega = dOmc * dPhi;
    let deltaInt = [0, 0, 0];
    for (let it = 0; it < nTheta; it++) {
      const omc = (it + 0.5) * dOmc;
      const cosT = 1 - omc;
      const sinT = Math.sqrt(Math.max(0, omc * (2 - omc)));
      for (let ip = 0; ip < nPhi; ip++) {
        const phi = (ip + 0.5) * dPhi;
        const cp = Math.cos(phi);
        const sp = Math.sin(phi);
        const dir = norm([
          n[0] * cosT + sinT * (t[0] * cp + bt[0] * sp),
          n[1] * cosT + sinT * (t[1] * cp + bt[1] * sp),
          n[2] * cosT + sinT * (t[2] * cp + bt[2] * sp)
        ]);
        const tHit = intersectFiniteSphereDeltaRay(receiver, dir, center, radius, smoothM2);
        if (tHit <= 0) {
          continue;
        }
        const le = evaluateFiniteSphereDeltaRayLe(centerDist, tHit, intensity, radius, cutoff, smoothM2);
        const cone = spot
          ? spotConeAttenuation(spot.coneCos, spot.penumbraCos, -dot(dir, spot.dir))
          : 1.0;
        const w = brdfWeight(dir) * cone * dOmega;
        deltaInt[0] += le[0] * w;
        deltaInt[1] += le[1] * w;
        deltaInt[2] += le[2] * w;
      }
    }
    return { cont, deltaInt, centerDist };
  }

  const normal = norm([0.15, 0.2, 1.0]);
  const view = norm([-0.2, 0.1, 1.0]);
  const brdf = (wi) => {
    const ndl = Math.max(0, dot(normal, wi));
    const h = norm([wi[0] + view[0], wi[1] + view[1], wi[2] + view[2]]);
    const spec = Math.max(0, dot(normal, h)) ** 12;
    return ndl * (0.65 + 0.35 * spec);
  };

  // 1. Outward sphere with active cutoff window (smooth = 0, cutoff = 2.0):
  // Proves Delta, Continuous, AND analytic Nusselt irradiance law agree.
  const lambertNormal = [0, 0, 1];
  const r1 = compareContinuousVsDelta({
    receiver: [0, 0, 0],
    center: [0, 0, 1.6],
    radius: 0.4,
    intensity: [12.0, 8.0, 4.0],
    cutoff: 2.0,
    smoothM2: 0.0,
    brdfWeight: (wi) => Math.max(0, dot(lambertNormal, wi))
  });
  const expectedNusseltScale = finiteSphereSurfaceWindow(1.6, 0.4, 2.0) / (1.6 * 1.6);
  for (let c = 0; c < 3; c++) {
    const expected = [12.0, 8.0, 4.0][c] * expectedNusseltScale;
    near(r1.cont[c], expected, 3e-4);
    near(r1.deltaInt[c], expected, 2e-3);
    near(r1.cont[c], r1.deltaInt[c], 2e-3);
  }

  // 2. Outward sphere interior & exact IEEE boundary (smooth = 0, d_c <= r): valid known-zero on BOTH paths!
  for (const interiorPos of [[0, 0, 1.5], [0, 0, 1.25], [0, 0, 1.0]]) {
    const rIn = compareContinuousVsDelta({
      receiver: interiorPos,
      center: [0, 0, 1.5],
      radius: 0.5,
      intensity: [25, 20, 15],
      cutoff: 2.0,
      smoothM2: 0.0,
      brdfWeight: () => 1.0
    });
    assert.deepEqual(rIn.cont, [0, 0, 0]);
    assert.deepEqual(rIn.deltaInt, [0, 0, 0]);
  }
  // Infinitesimally outside outward sphere surface (d_c = r + 1e-5): both subtend 2*pi hemisphere -> 2*I / r^2
  const rNearSurf = compareContinuousVsDelta({
    receiver: [0, 0, 1.0 - 1e-5],
    center: [0, 0, 1.5],
    radius: 0.5,
    intensity: [25, 20, 15],
    cutoff: 0.0,
    smoothM2: 0.0,
    brdfWeight: () => 1.0
  });
  for (let c = 0; c < 3; c++) {
    near(rNearSurf.cont[c], rNearSurf.deltaInt[c], 2e-3);
  }

  // 3. Cycles Quadratic-Smooth exterior (smooth = 0.35, cutoff = 3.2) with non-Lambertian glossy lobe
  const rSmoothOut = compareContinuousVsDelta({
    receiver: [0.1, -0.2, 0.0],
    center: [-0.3, 0.25, 1.75],
    radius: 0.45,
    intensity: [18.0, 14.0, 9.0],
    cutoff: 3.2,
    smoothM2: 0.35,
    brdfWeight: brdf
  });
  for (let c = 0; c < 3; c++) {
    assert.ok(rSmoothOut.cont[c] > 0.5);
    near(rSmoothOut.cont[c], rSmoothOut.deltaInt[c], 3e-3);
  }

  // 4. Cycles Quadratic-Smooth ENCLOSING INTERIOR (smooth = 0.35, d_c < r):
  // Both continuous 4*pi sampler and Delta t_far exit hit agree!
  const rSmoothIn = compareContinuousVsDelta({
    receiver: [0.05, -0.08, 1.65],
    center: [0.0, 0.0, 1.75],
    radius: 0.5,
    intensity: [10.0, 7.0, 5.0],
    cutoff: 3.0,
    smoothM2: 0.35,
    brdfWeight: brdf
  });
  for (let c = 0; c < 3; c++) {
    assert.ok(rSmoothIn.cont[c] > 1.0);
    near(rSmoothIn.cont[c], rSmoothIn.deltaInt[c], 3e-3);
  }

  // 5. Finite-radius SpotLight with smooth penumbra cone
  const spotDir = norm([0.2, -0.15, -1.0]);
  const rSpot = compareContinuousVsDelta({
    receiver: [0.0, 0.0, 0.0],
    center: [-0.25, 0.2, 1.9],
    radius: 0.38,
    intensity: [30.0, 22.0, 16.0],
    cutoff: 4.0,
    smoothM2: 0.0,
    spot: { dir: spotDir, coneCos: 0.72, penumbraCos: 0.92 },
    brdfWeight: brdf
  });
  for (let c = 0; c < 3; c++) {
    assert.ok(rSpot.cont[c] > 0.5);
    near(rSpot.cont[c], rSpot.deltaInt[c], 3e-3);
  }
});

test("distant finite-radius sphere Delta ray intersection is cancellation-free in IEEE-754 f32", () => {
  const f32 = Math.fround;
  const f32Intersect = (origin, direction, center, radius, smoothM2) => {
    const r = f32(radius);
    if (!(r > 0)) {
      return -1;
    }
    const ox = f32(f32(center[0]) - f32(origin[0]));
    const oy = f32(f32(center[1]) - f32(origin[1]));
    const oz = f32(f32(center[2]) - f32(origin[2]));
    const centerDistSq = f32(f32(f32(ox * ox) + f32(oy * oy)) + f32(oz * oz));
    const r2 = f32(r * r);
    if (smoothM2 <= 0 && centerDistSq <= r2) {
      return -1;
    }
    const dx = f32(direction[0]);
    const dy = f32(direction[1]);
    const dz = f32(direction[2]);
    const tProj = f32(f32(f32(ox * dx) + f32(oy * dy)) + f32(oz * dz));
    const px = f32(ox - f32(dx * tProj));
    const py = f32(oy - f32(dy * tProj));
    const pz = f32(oz - f32(dz * tProj));
    const perpSq = f32(f32(f32(px * px) + f32(py * py)) + f32(pz * pz));
    if (perpSq > r2) {
      return -1;
    }
    const halfChord = f32(Math.sqrt(Math.max(0, f32(r2 - perpSq))));
    let tHit = -1;
    if (centerDistSq > r2) {
      if (tProj > 0) {
        tHit = f32(f32(centerDistSq - r2) / f32(tProj + halfChord));
      }
    } else if (centerDistSq < r2 && tProj < 0) {
      tHit = f32(f32(r2 - centerDistSq) / f32(halfChord - tProj));
    } else {
      tHit = f32(tProj + halfChord);
    }
    return tHit > 0 ? tHit : -1;
  };

  // At d ~ 206.16 m with r = 0.04 m (r^2 = 0.0016), 1 ULP of center_dist_sq = 42500.0 in f32 is 0.00390625 (> 2.4x r^2),
  // which caused false hits at bPerp = 0.055 m under naive center_dist_sq - t_proj * t_proj.
  const origin = [0, 0, 0];
  const center = [30, 40, 200];
  const radius = 0.04;
  const ux = -40 / 50;
  const uy = 30 / 50;
  for (const [bPerp, expectHit] of [
    [0.0, true],
    [0.025, true],
    [0.035, true],
    [0.045, false],
    [0.055, false],
    [0.12, false]
  ]) {
    const tx = center[0] + ux * bPerp;
    const ty = center[1] + uy * bPerp;
    const tz = center[2];
    const tl = Math.hypot(tx, ty, tz);
    const dir = [f32(tx / tl), f32(ty / tl), f32(tz / tl)];
    const tF32 = f32Intersect(origin, dir, center, radius, 0.0);
    const tF64 = intersectFiniteSphereDeltaRay(origin, dir, center, radius, 0.0);
    if (expectHit) {
      assert.ok(tF32 > 200 && tF64 > 200, `expected hit at bPerp=${bPerp}, got f32=${tF32}, f64=${tF64}`);
      near(tF32, tF64, 1e-5);
    } else {
      assert.equal(tF32, -1, `expected f32 miss at bPerp=${bPerp}, got ${tF32}`);
      assert.equal(tF64, -1, `expected f64 miss at bPerp=${bPerp}, got ${tF64}`);
    }
  }
});
