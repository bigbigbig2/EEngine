import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { SpotLight } from "../../.test-dist/light/SpotLight.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import {setInternalAuthoredDirectionalEmitter,setInternalLightRadiometry} from "../../.test-dist/light/InternalLightRadiometry.js";
import {buildGlassSourceDirectory,packGlassSourceSuffix,GLASS_SOURCE_RECORD_VEC4S,GLASS_SOURCE_FOOTER_MAGIC,GLASS_SOURCE_BOUND_GEOMETRY,GLASS_SOURCE_NONE} from "../../.test-dist/render/lighting/GlassSourcePublication.js";
import { GPULightCollection, packRectAreaLightRecord } from "../../.test-dist/gpu/LightDatabase.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Color } from "../../.test-dist/core/Color.js";
import { giExtractLightRecords, giDiffLightSnapshots, giBuildLightGridCpu } from "../../.test-dist/render/gi/GiLightGrid.js";
import {
  AMBIENT_FILL_UNIFORM_BYTES,
  classifyRectAreaLightRole,
  evaluateAmbientFillFormFactorCpu,
  packAmbientFillUniform
} from "../../.test-dist/shaders/ambient_fill.js";

globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512
};

function exactStokesRectFormFactor(p, n, center, rightU, upU, hw, hh) {
  const c0 = [
    center[0] - rightU[0] * hw - upU[0] * hh - p[0],
    center[1] - rightU[1] * hw - upU[1] * hh - p[1],
    center[2] - rightU[2] * hw - upU[2] * hh - p[2]
  ];
  const c1 = [
    center[0] + rightU[0] * hw - upU[0] * hh - p[0],
    center[1] + rightU[1] * hw - upU[1] * hh - p[1],
    center[2] + rightU[2] * hw - upU[2] * hh - p[2]
  ];
  const c2 = [
    center[0] + rightU[0] * hw + upU[0] * hh - p[0],
    center[1] + rightU[1] * hw + upU[1] * hh - p[1],
    center[2] + rightU[2] * hw + upU[2] * hh - p[2]
  ];
  const c3 = [
    center[0] - rightU[0] * hw + upU[0] * hh - p[0],
    center[1] - rightU[1] * hw + upU[1] * hh - p[1],
    center[2] - rightU[2] * hw + upU[2] * hh - p[2]
  ];
  const norm = (v) => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const verts = [c0, c1, c2, c3].map(norm);
  let vx = 0,
    vy = 0,
    vz = 0;
  for (let i = 0; i < 4; i++) {
    const a = verts[i];
    const b = verts[(i + 1) & 3];
    const c = Math.max(-1, Math.min(1, dot(a, b)));
    const theta = Math.acos(c);
    const cr = cross(a, b);
    const cl = Math.hypot(cr[0], cr[1], cr[2]);
    if (cl > 1e-12) {
      const f = theta / (2 * Math.PI * cl);
      vx += cr[0] * f;
      vy += cr[1] * f;
      vz += cr[2] * f;
    }
  }
  const len = Math.hypot(vx, vy, vz);
  if (len <= 1e-12) return 0;
  const dCenter = [center[0] - p[0], center[1] - p[1], center[2] - p[2]];
  const behind = dot(dCenter, cross(rightU, upU)) < 0;
  const vzSigned = (vx * n[0] + vy * n[1] + vz * n[2]) * (behind ? -1 : 1);
  if (vzSigned * vzSigned >= len * len * len) return vzSigned > 0 ? Math.min(vzSigned, 1) : 0;
  const cl = Math.min(len, 1);
  const z = Math.max(-1, Math.min(1, vzSigned / len));
  const oml = Math.max(1 - cl, 0);
  const omz2 = Math.max(1 - z * z, 1e-7);
  const c1a = Math.max(-1, Math.min(1, (-z * Math.sqrt(oml)) / Math.sqrt(Math.max(cl * omz2, 1e-12))));
  const c2a = Math.max(-1, Math.min(1, Math.sqrt(oml / omz2)));
  return Math.max(
    0,
    (cl * z * Math.acos(c1a) + Math.acos(c2a) - Math.sqrt(Math.max(oml * (cl - z * z), 0))) / Math.PI
  );
}

function createFakeGraphics() {
  const writes = [];
  const makeBuffer = ({ size, usage }) => ({
    size,
    usage,
    destroyed: false,
    destroy() {
      this.destroyed = true;
    }
  });
  const device = {
    createBuffer: makeBuffer,
    createTexture: () => ({
      createView: () => ({}),
      destroy() {}
    }),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
    queue: {
      writeBuffer(buffer, offset, data) {
        writes.push({ buffer, offset, byteLength: data.byteLength ?? data.length });
      },
      writeTexture() {}
    }
  };
  const command = {
    gpuDone: Promise.resolve(),
    writeBuffer(buffer, offset, data) {
      writes.push({ buffer, offset, byteLength: data.byteLength ?? data.length });
    },
    copyBufferToBuffer() {},
    allocateTransientValueBuffer(_type, _value) {
      return makeBuffer({ size: 64, usage: 0 });
    },
    allocateTransientBufferAndLoad(data) {
      return makeBuffer({ size: data?.byteLength ?? 64, usage: 0 });
    },
    constructComputePass() {
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {}
      };
    },
    gpu_encoder: {
      copyBufferToBuffer() {}
    },
    onAborted: { addOne() {} },
    onSubmitted: { addOne() {} },
    onFinished: { addOne() {} }
  };
  return {
    graphics: {
      device,
      samplers: {
        obtain() {
          return {};
        }
      },
      resource_accounting: {
        created() {
          return {};
        },
        destroyed() {}
      }
    },
    command,
    writes
  };
}

test("R3 authored role never changes physical source participation", () => {
  assert.equal(
    classifyRectAreaLightRole({ areaRole: "auto", castsShadow: false, distance: 0, width: 74, height: 60 }),
    "direct"
  );
  assert.equal(
    classifyRectAreaLightRole({ areaRole: "auto", castsShadow: false, distance: 20, width: 2.4, height: 7.8 }),
    "direct"
  );
  // Shadow-casting macro rect must remain direct.
  assert.equal(
    classifyRectAreaLightRole({ areaRole: "auto", castsShadow: true, distance: 0, width: 74, height: 60 }),
    "direct"
  );
  // Finite-radius macro rect must remain direct.
  assert.equal(
    classifyRectAreaLightRole({ areaRole: "auto", castsShadow: false, distance: 50, width: 74, height: 60 }),
    "direct"
  );
  // Studio softbox (large area? no, 4x4 < 16m extent) remains direct.
  assert.equal(
    classifyRectAreaLightRole({ areaRole: "auto", castsShadow: false, distance: 0, width: 4, height: 4 }),
    "direct"
  );
  // Explicit role is only an authoring hint; finite cutoff must stay intact.
  assert.equal(
    classifyRectAreaLightRole({ areaRole: "direct", castsShadow: false, distance: 0, width: 74, height: 60 }),
    "direct"
  );
  assert.equal(
    classifyRectAreaLightRole({ areaRole: "ambientFill", castsShadow: false, distance: 20, width: 2, height: 2 }),
    "direct"
  );
});

test("Warehouse 14-light fixture retains all sources and preserves topology revision only for value edits", () => {
  const { graphics, command } = createFakeGraphics();
  const scene = new Scene();
  const collection = scene.lights;
  const highbays = [];
  for (let i = 0; i < 12; i++) {
    const l = new RectAreaLight();
    l.width = 2.4;
    l.height = 7.8;
    l.distance = 20;
    l.intensity = 150;
    l.position.set((i % 4) * 12, 11.5, Math.floor(i / 4) * 16);
    highbays.push(l);
    scene.add(l);
  }
  const floorBounce = new RectAreaLight();
  floorBounce.width = 74;
  floorBounce.height = 60;
  floorBounce.distance = 0;
  floorBounce.intensity = 1.2;
  floorBounce.position.set(0, 0.2, 0);
  scene.add(floorBounce);

  const ceilingBounce = new RectAreaLight();
  ceilingBounce.width = 74;
  ceilingBounce.height = 60;
  ceilingBounce.distance = 0;
  ceilingBounce.intensity = 1.8;
  ceilingBounce.position.set(0, 12.2, 0);
  scene.add(ceilingBounce);

  const gpuLights = new GPULightCollection(graphics, collection);
  gpuLights.build(command);

  assert.equal(gpuLights.ambientFillCount, 0);
  assert.equal(gpuLights.hasAmbientFill, false);
  assert.equal(gpuLights.activeLocalLightIds.length, 14);
  assert.equal(gpuLights.ambientFillUniform.size, AMBIENT_FILL_UNIFORM_BYTES);
  const revAfterInitial = gpuLights.publicationTopologyRevision;
  assert.ok(revAfterInitial >= 1);

  // Value-only edit (intensity/position) MUST NOT bump publicationTopologyRevision.
  highbays[0].intensity = 220;
  highbays[0].position.set(2, 11.5, 0);
  gpuLights.build(command);
  assert.equal(gpuLights.publicationTopologyRevision, revAfterInitial);

  // Adding a light MUST bump publicationTopologyRevision.
  const extra = new RectAreaLight();
  extra.width = 2.4;
  extra.height = 7.8;
  extra.distance = 20;
  extra.intensity = 100;
  scene.add(extra);
  gpuLights.build(command);
  assert.equal(gpuLights.activeLocalLightIds.length, 15);
  assert.equal(gpuLights.publicationTopologyRevision, revAfterInitial + 1);

  const beforeSwap = gpuLights.publicationTopologyRevision;
  scene.remove(highbays[0]);
  const replacement = new RectAreaLight();
  replacement.width=2.4; replacement.height=7.8; replacement.distance=20; replacement.intensity=220;
  scene.add(replacement);
  gpuLights.build(command);
  assert.equal(gpuLights.activeLocalLightIds.length, 15);
  assert.equal(gpuLights.publicationTopologyRevision, beforeSwap+1, "same count, different slot owners invalidate history");
  assert.notEqual(highbays[0].id, replacement.id);
  const beforeReorder=gpuLights.publicationTopologyRevision;
  scene.remove(highbays[1]); scene.add(highbays[1]);
  gpuLights.build(command);
  assert.equal(gpuLights.publicationTopologyRevision, beforeReorder+1, "reorder must not reuse another source's reservoir");
  // Strength/position edits use the existing publicationRevision path.
  const beforeEdit=gpuLights.publicationTopologyRevision;
  const beforePublication=gpuLights.publicationRevision;
  replacement.intensity=222;
  gpuLights.build(command);
  assert.equal(gpuLights.publicationTopologyRevision,beforeEdit);
  assert.equal(gpuLights.publicationRevision,beforePublication+1);
  gpuLights.destroy();
});

test("R3 fourth/fifth/sixth rects retain identical physical route and GI radiometry", () => {
  const { graphics, command } = createFakeGraphics();
  const scene = new Scene();
  const collection = scene.lights;
  for (let i = 0; i < 6; i++) {
    const l = new RectAreaLight();
    l.width = 50;
    l.height = 50;
    l.distance = i===4 ? 50 : 0;
    l.areaRole = i===4 ? "ambientFill" : "auto";
    l.casts_shadow = i===5;
    l.twoSided = i===4;
    l.intensity = 1 + i;
    l.position.set(0, 10 + i, 0);
    scene.add(l);
  }
  const gpuLights = new GPULightCollection(graphics, collection);
  gpuLights.build(command);

  assert.equal(gpuLights.ambientFillCount, 0);
  assert.equal(gpuLights.activeLocalLightIds.length, 6);
  const src=collection.elements;
  const records=giExtractLightRecords(gpuLights);
  const packed=giBuildLightGridCpu(records,[0,0,0],3);
  assert.equal(records.length,6);
  for(let i=0;i<6;i++){
    const rec=records[i], l=src[i], direct=packRectAreaLightRecord(l);
    const sides=l.twoSided?2:1;
    const reconstructedL=rec.colorIntensity[0]/(Math.PI*sides*4*rec.rectHalfW*rec.rectHalfH);
    assert.ok(Math.abs(reconstructedL-direct.color[0])<1e-7);
    assert.equal(rec.id,l.id);
    assert.equal(rec.range,l.distance);
    assert.equal(rec.castsShadow,l.casts_shadow);
    assert.equal(packed.recordData[i*16+3],l.casts_shadow?3:-4);
  }
  const before=records;
  src[4].intensity+=0.00001;
  const after=giExtractLightRecords(gpuLights);
  const delta=giDiffLightSnapshots(before,after);
  assert.ok(delta.fullReset||delta.dirtyBoxes.length>0, "A representable small edit cannot vanish on successive snapshots");
  gpuLights.destroy();
});

test("Analytic AmbientFill diffuse form factor stays <= 3% center / <= 5% edge vs exact Stokes and preserves glossy sheen", () => {
  const entry = {
    position: [0, 12.2, 0],
    direction: [0, -1, 0],
    rightUnit: [1, 0, 0],
    halfWidth: 37,
    halfHeight: 30,
    radiance: [1.8, 1.8, 1.8],
    flags: 0
  };
  const upUnit = [0, 0, 1];
  const packed = packAmbientFillUniform([entry]);
  assert.equal(packed.byteLength, AMBIENT_FILL_UNIFORM_BYTES);
  assert.equal(new Uint32Array(packed, 0, 1)[0], 1);

  const cases = [
    { name: "center-floor", p: [0, 0, 0], n: [0, 1, 0], v: [0, 0.5, 0.866], maxRel: 0.03 },
    { name: "mid-floor", p: [15, 0, 10], n: [0, 1, 0], v: [-0.3, 0.4, 0.866], maxRel: 0.03 },
    { name: "edge-floor", p: [34, 0, 27], n: [0, 1, 0], v: [-0.5, 0.5, 0.707], maxRel: 0.05 },
    { name: "center-wall", p: [0, 4, 20], n: [0, 0, -1], v: [0, 0.2, -0.98], maxRel: 0.03 },
    { name: "edge-wall", p: [35, 6, 25], n: [-1, 0, 0], v: [-0.8, 0.2, -0.56], maxRel: 0.05 },
    { name: "tilted-mid", p: [10, 3, 5], n: [0.2, 0.96, 0.2], v: [0, 0.3, 0.95], maxRel: 0.03 }
  ];
  for (const c of cases) {
    const nLen = Math.hypot(c.n[0], c.n[1], c.n[2]);
    const n = c.n.map((x) => x / nLen);
    const vLen = Math.hypot(c.v[0], c.v[1], c.v[2]);
    const v = c.v.map((x) => x / vLen);
    const exact = exactStokesRectFormFactor(c.p, n, entry.position, entry.rightUnit, upUnit, entry.halfWidth, entry.halfHeight);
    const approx = evaluateAmbientFillFormFactorCpu(entry, c.p, n, v, 0.08);
    const relErr = Math.abs(approx.diffuseFormFactor - exact) / Math.max(exact, 1e-4);
    assert.ok(
      relErr <= c.maxRel,
      `${c.name}: analytic=${approx.diffuseFormFactor.toFixed(5)} exact=${exact.toFixed(5)} relErr=${(relErr * 100).toFixed(2)}% > ${(c.maxRel * 100).toFixed(1)}%`
    );
  }
  // Glossy epoxy floor reflection hitting the 74x60m ceiling bounce at z = -21.1m must show strong specular sheen.
  const glossy = evaluateAmbientFillFormFactorCpu(entry, [0, 0, 0], [0, 1, 0], [0, 0.5, 0.8660254], 0.08);
  assert.ok(glossy.specularCoverage > 0.95, `expected strong roof sheen on epoxy floor, got ${glossy.specularCoverage}`);
});


test("Glass complete actual typed source directory has no camera/peak/first3 truncation, exact range/radius/spot and bounded trace suffix",()=>{
 const {graphics,command}=createFakeGraphics();const scene=new Scene();
 const points=Array.from({length:5},(_,i)=>{const l=new PointLight();l.intensity=i===3?1e-7:1+i;l.position.set(i===4?120:i,0,0);l.distance=i===3?0:8;l.radius=i===3?0:.2;l.casts_shadow=true;l.updateMatrices();scene.add(l);return l;});
 setInternalLightRadiometry(points[3],{kind:"quadratic-smooth",smooth:1});
 const spot=new SpotLight();spot.intensity=2;spot.angle=.42;spot.penumbra=.33;spot.distance=17;spot.radius=.37;spot.updateMatrices();scene.add(spot);
 const rect=new RectAreaLight();rect.width=4;rect.height=2;rect.twoSided=true;rect.radiance=3;rect.updateMatrices();scene.add(rect);
 const source=new RectAreaLight();source.width=source.height=2;source.position.set(0,0,4);source.updateMatrices();source.casts_shadow=true;source.radiance=1;
 const words=Object.freeze(Array.from({length:821},(_,i)=>Math.fround(i/821)));
 const sourceProfile=Object.freeze({key:"actual-test-source",sourceGeometryIdentity:"release:source:slot",words});
 setInternalAuthoredDirectionalEmitter(source,{profile:sourceProfile,geometryIdentity:"actual-test-source",corners:[[-1,-1,4],[1,-1,4],[1,1,4],[-1,1,4]],authoredNormal:[0,0,-1],sourceTriangleIndices:[0,1]});scene.add(source);
 const directional=new DirectionalLight();directional.intensity=.2;directional.radius=.013;directional.casts_shadow=false;directional.updateMatrices();scene.add(directional);
 const owner=new GPULightCollection(graphics,scene.lights);owner.build(command);
 const directory=buildGlassSourceDirectory(owner,[{materialSlot:97,authoredSky:sourceProfile}]);const raw=directory.words,f=new Float32Array(raw.buffer),w=GLASS_SOURCE_RECORD_VEC4S*4;
 assert.equal(directory.count,9);assert.equal(w,28);
 assert.deepEqual(Array.from({length:5},(_,i)=>raw[i*w+19]),[0,1,2,3,4]);
 // Fourth rare source and fifth far source are actual records, not fixture-only injected lights.
 assert.equal(f[3*w+4],owner.pointLights.get(3).color[0]);assert.ok(f[3*w+4]>0&&f[3*w+4]<1e-4);assert.equal(f[3*w+3],0);assert.equal(f[3*w+15],0);assert.equal(f[3*w+14],1);
 assert.equal(f[4*w],120);assert.equal(f[5*w+7],1);assert.equal(f[5*w+11],owner.spotLights.get(0).coneCos);assert.equal(f[5*w+12],owner.spotLights.get(0).penumbraCos);assert.equal(f[5*w+15],owner.spotLights.get(0).radius);
 assert.equal(f[6*w+7],2);assert.equal(f[6*w+4],owner.rectAreaLights.get(0).color[0]);assert.equal(f[6*w+16],owner.rectAreaLights.get(0).right_half[0]);assert.ok((raw[6*w+23]&2)!==0);
 assert.equal(f[7*w+7],2);assert.ok((raw[7*w+23]&GLASS_SOURCE_BOUND_GEOMETRY)!==0);assert.deepEqual([...raw.slice(7*w+24,7*w+27)],[97,0,1]);
 assert.equal(f[8*w+7],3);assert.equal(f[8*w+15],owner.directionalLights.get(0).disk_radius);
 const traceBytes=16*4096,bufferBytes=traceBytes+directory.words.byteLength+64,suffix=packGlassSourceSuffix(directory,bufferBytes,traceBytes);
 assert.equal(suffix.byteOffset,traceBytes+64);assert.deepEqual([...suffix.words.slice(-4)],[9,suffix.byteOffset/16,traceBytes/16,GLASS_SOURCE_FOOTER_MAGIC]);
 const absoluteProfile=suffix.words[7*w+11],relative=(absoluteProfile-suffix.byteOffset/16)*4,profile=new Float32Array(suffix.words.buffer,relative*4,821);assert.deepEqual([...profile],words);
 assert.throws(()=>packGlassSourceSuffix(directory,traceBytes+directory.words.byteLength-16,traceBytes),/overlaps/);
 const deltaTrace=5*16*512,deltaBytes=deltaTrace/5,deltaSuffix=packGlassSourceSuffix(directory,deltaTrace+deltaBytes+directory.words.byteLength,deltaTrace,true);
 assert.equal(deltaSuffix.words.at(-2)>>>0,(deltaTrace/16|0x80000000)>>>0);assert.equal(deltaSuffix.byteOffset,deltaTrace+deltaBytes);
 assert.throws(()=>packGlassSourceSuffix(directory,deltaTrace+directory.words.byteLength,deltaTrace,true),/overlaps/);
 const missing=buildGlassSourceDirectory(owner,[]);assert.equal(missing.words[7*w+24],GLASS_SOURCE_NONE);assert.ok((missing.words[7*w+23]&GLASS_SOURCE_BOUND_GEOMETRY)!==0);
 const old=owner.publicationTopologyRevision;scene.remove(points[3]);const replaced=new PointLight();replaced.position.set(220,0,0);replaced.intensity=2e-7;replaced.updateMatrices();scene.add(replaced);owner.build(command);
 const next=buildGlassSourceDirectory(owner,[{materialSlot:97,authoredSky:sourceProfile}]);assert.equal(next.count,9);assert.notEqual(owner.publicationTopologyRevision,old);assert.equal(new Float32Array(next.words.buffer)[4*w],220);
});


test("every actual physical light property notifies the original SceneLights owner once, preserving slots/defaults/color sharing/serialization shape",()=>{
 const {graphics,command}=createFakeGraphics(),scene=new Scene(),point=new PointLight(),spot=new SpotLight(),rect=new RectAreaLight();scene.add(point,spot,rect);void scene.changeRevision;
 const owner=new GPULightCollection(graphics,scene.lights);owner.build(command);const topology=owner.publicationTopologyRevision;
 const change=(fn,check)=>{const version=scene.lights.version,revision=owner.publicationRevision;fn();void scene.changeRevision;assert.equal(scene.lights.version,version+1);assert.equal(owner.update(command,false,false),true);assert.notEqual(owner.publicationRevision,revision);assert.equal(owner.publicationTopologyRevision,topology);check?.();};
 const same=(fn)=>{const version=scene.lights.version,revision=owner.publicationRevision;fn();void scene.changeRevision;assert.equal(scene.lights.version,version);assert.equal(owner.update(command,false,false),false);assert.equal(owner.publicationRevision,revision);};
 change(()=>point.color.set(.1,.2,.3,1),()=>assert.equal(owner.pointLights.get(0).color[0],Math.fround(.1*point.intensity)));
 same(()=>point.color.set(.1,.2,.3,.5)); // alpha does not contribute radiometric power
 change(()=>point.radius=.27,()=>assert.equal(owner.pointLights.get(0).radius,Math.fround(.27)));
 change(()=>point.distance=0,()=>assert.equal(owner.pointLights.get(0).distance,0));
 change(()=>point.near_clip_distance=.031,()=>assert.equal(owner.pointLights.get(0).near_clip_distance,Math.fround(.031)));
 change(()=>point.casts_shadow=false,()=>assert.equal(owner.pointLights.get(0).flags&8,0));same(()=>point.casts_shadow=false);
 change(()=>spot.angle=.7,()=>assert.equal(owner.spotLights.get(0).coneCos,Math.fround(Math.cos(.7))));
 change(()=>spot.penumbra=.42,()=>assert.equal(owner.spotLights.get(0).penumbraCos,Math.fround(Math.cos(.7*(1-.42)))));
 change(()=>spot.distance=15,()=>assert.equal(owner.spotLights.get(0).distance,15));
 change(()=>rect.width=3,()=>assert.equal(owner.rectAreaLights.get(0).right_half[0],1.5));
 change(()=>rect.height=2,()=>assert.equal(Math.hypot(...owner.rectAreaLights.get(0).up_half),1));
 change(()=>rect.distance=6,()=>assert.equal(owner.rectAreaLights.get(0).distance,6));
 change(()=>rect.twoSided=true,()=>assert.ok((owner.rectAreaLights.get(0).flags&2)!==0));same(()=>rect.twoSided=true);
 const shared=new Color(.1,.2,.3);same(()=>point.color=shared);change(()=>spot.color=shared);
 const version=scene.lights.version;shared.set(.4,.5,.6,1);void scene.changeRevision;assert.equal(scene.lights.version,version+2);owner.update(command,false,false);
 assert.equal(owner.pointLights.get(0).color[0],Math.fround(.4*point.intensity));assert.equal(owner.spotLights.get(0).color[0],Math.fround(.4*spot.intensity));
 change(()=>point.color=new Color(.2,.3,.4,1));change(()=>shared.set(.6,.5,.4,1),()=>{assert.equal(owner.pointLights.get(0).color[0],Math.fround(.2*point.intensity));assert.equal(owner.spotLights.get(0).color[0],Math.fround(.6*spot.intensity));});
 for(const name of ['color','radius','near_clip_distance','casts_shadow','distance'])assert.ok(Object.keys(point).includes(name),name+' is own enumerable as before');
 for(const name of ['width','height','distance','twoSided','areaRole'])assert.ok(Object.keys(rect).includes(name),name+' is own enumerable as before');
 const copied=new PointLight();copied.copy(point);assert.notEqual(copied.color,point.color);assert.deepEqual([copied.color.r,copied.radius,copied.distance,copied.near_clip_distance,copied.casts_shadow],[point.color.r,point.radius,point.distance,point.near_clip_distance,point.casts_shadow]);
});

test("R3 admitted source radiometry routing uses the actual transactional typed light publication",()=>{
  const {graphics,command}=createFakeGraphics(),scene=new Scene();
  const rect=new RectAreaLight();rect.intensity=10;rect.casts_shadow=false;scene.add(rect);
  const owner=new GPULightCollection(graphics,scene.lights);
  owner.build(command);assert.equal(owner.hasAuthoredSourceRadiometry,false);
  setInternalLightRadiometry(rect,{kind:"quadratic-smooth",smooth:1});
  owner.build(command);assert.equal(owner.hasAuthoredSourceRadiometry,true);assert.equal(owner.hasShadowedAuthoredRadiometry,false);
  rect.casts_shadow=true;owner.build(command);assert.equal(owner.hasShadowedAuthoredRadiometry,true);
  rect.intensity=0;owner.build(command);assert.equal(owner.hasAuthoredSourceRadiometry,false);assert.equal(owner.hasShadowedAuthoredRadiometry,false);
  owner.destroy();
});
