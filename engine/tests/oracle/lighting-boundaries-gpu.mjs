import {
  LIGHT_DATABASE_READ_WGSL,
  POINT_LIGHT_RECORD_TYPE,
  SPOT_LIGHT_RECORD_TYPE,
  POINT_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_DEFINITION
} from "../../.test-dist/gpu/LightDatabase.js";
export async function runLightingBoundariesGpuOracle(device) {
  const cases = [
    {
      name: "radius-support-shell",
      expression: "light_sphere_distance_attenuation(2.5, 2.0, 1.0)",
      expected: (1 - 0.5 ** 4) ** 2 / 2.5 ** 2
    },
    {
      name: "finite-support-edge",
      expression: "light_sphere_distance_attenuation(3.0, 2.0, 1.0)",
      expected: 0
    },
    { name: "unbounded", expression: "light_sphere_distance_attenuation(10.0, 0.0, 0.0)", expected: 0.01 },
    {
      name: "huge-default-spot-distance",
      expression: "light_sphere_distance_attenuation(4.0, 0.1, 3.402823466e38)",
      expected: 1 / 16
    },
    ...[0.49, 0.5, 0.51].map((value) => ({
      name: `hard-cone-${value}`,
      expression: `light_get_spot_attenuation(0.5, 0.5, ${value})`,
      expected: value >= 0.5 ? 1 : 0
    })),
    { name: "soft-cone", expression: "light_get_spot_attenuation(0.5, 0.9, 0.7)", expected: 0.5 }
  ];
  const output = device.createBuffer({
    label: "L3.0 boundary values",
    size: 256,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const download = device.createBuffer({
    label: "L3.0 boundary readback",
    size: 256,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const code = `${LIGHT_DATABASE_READ_WGSL}
@group(0) @binding(0) var<storage, read_write> output: array<f32>;
@compute @workgroup_size(1) fn probe() {
  ${cases.map((test, i) => `output[${i}u] = ${test.expression};`).join("\n")}
  var point: ${POINT_LIGHT_RECORD_TYPE.wgsl_ref};
  point.position = vec3f(0.0); point.radius = 0.1; point.distance = 1.0; point.color = vec3f(1.0);
  let incident = get_point_light_info(point, vec3f(0.0));
  output[8] = incident.direction.x; output[9] = incident.direction.y;
  output[10] = incident.direction.z; output[11] = incident.radius;
  output[12] = incident.color.x;
  var spot: ${SPOT_LIGHT_RECORD_TYPE.wgsl_ref};
  spot.position = vec3f(0.0); spot.radius = 0.1; spot.distance = 1.0; spot.color = vec3f(1.0);
  spot.direction = vec3f(0.0, 0.0, -1.0); spot.coneCos = 0.5; spot.penumbraCos = 0.5;
  let spot_incident = get_spot_light_info(spot, vec3f(0.0));
  output[13] = spot_incident.direction.x; output[14] = spot_incident.direction.y;
  output[15] = spot_incident.direction.z; output[16] = spot_incident.radius;
  output[17] = spot_incident.color.x;
}`;
    const module = device.createShaderModule({ label: "L3.0 actual LightDatabase math", code });
    const errors = (await module.getCompilationInfo()).messages.filter((message) => message.type === "error");
    if (errors.length) throw new Error(JSON.stringify(errors));
    const pipeline = await device.createComputePipelineAsync({
      label: "L3.0 boundary probe",
      layout: "auto",
      compute: { module, entryPoint: "probe" }
    });
    const group = device.createBindGroup({
      label: "L3.0 boundary outputs",
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }]
    });
    const encoder = device.createCommandEncoder({ label: "L3.0 independent boundary probe" });
    const pass = encoder.beginComputePass({ label: "L3.0 boundary math" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, download, 0, 256);
    device.queue.submit([encoder.finish()]);
    await download.mapAsync(GPUMapMode.READ);
    const values = [...new Float32Array(download.getMappedRange())];
    const results = cases.map((test, i) => ({
      ...test,
      actual: values[i],
      passed:
        Number.isFinite(values[i]) &&
        Math.abs(values[i] - test.expected) <= 1e-5 * Math.max(1, Math.abs(test.expected))
    }));
    for (const [name, start] of [
      ["point-emitter-center", 8],
      ["spot-emitter-center", 13]
    ]) {
      const actual = values.slice(start, start + 5);
      results.push({
        name,
        actual,
        passed: actual.every(Number.isFinite) && Math.hypot(...actual.slice(0, 3)) <= 1 && actual[3] <= 1
      });
    }
    // Culling and logarithmic boundaries are independently covered by local-light-work.
    // Log the complete independent expectation even on failure, preserving the original evidence.
    console.info(`L3.0 boundary results ${JSON.stringify(results)}`);
    if (results.some((result) => !result.passed))
      throw new Error(
        `Independent Lighting boundary failure: ${results
          .filter((result) => !result.passed)
          .map((result) => result.name)
          .join(", ")}`
      );
    return {
      verdict: "passed",
      results,
      limitations: ["Helper math probe; production culling/HDR separately verified", "No hardware counters"]
    };
  } finally {
    if (download.mapState === "mapped") download.unmap();
    download.destroy();
    output.destroy();
  }
}

/** Actual shared finite-emitter sample shader, not a full demanded frame.
 * Nonzero ordinary publication remains explicitly blocked. */
export async function runQuadraticSmoothSampleGpuOracle(device) {
  const { LIGHT_DATABASE_SAMPLE_WGSL, RECT_AREA_LIGHT_DESCRIPTOR, packPointLightRecord, packSpotLightRecord,
    packRectAreaLightRecord }=await import("../../.test-dist/gpu/LightDatabase.js");
  const { PointLight } = await import("../../.test-dist/light/PointLight.js");
  const { SpotLight } = await import("../../.test-dist/light/SpotLight.js");
  const { RectAreaLight } = await import("../../.test-dist/light/RectAreaLight.js");
  const { setInternalLightRadiometry } = await import("../../.test-dist/light/InternalLightRadiometry.js");
  const { BinaryReader } = await import("../../.test-dist/loaders/BinaryReader.js");
  const { writeWgslValue } = await import("../../.test-dist/core/WgslBufferIO.js");
  const {giBuildLightGridCpu,GI_LIGHT_GRID_RECORD_WORDS,GI_LIGHT_TYPE_RECT_AREA}=await import("../../.test-dist/render/gi/GiLightGrid.js");
  const q = [[.123,.456],[.75,.25],[.41,.97],[.03,.12],[.52,.68],[.81,.11],[.99,.47],[.19,.83]];
  const raw=new ArrayBuffer(25000*4),words=new Uint32Array(raw),writer=BinaryReader.fromArrayBuffer(raw);
  const pt=new PointLight(),sp=new SpotLight(),rect=new RectAreaLight();
  for(const light of [pt,sp]){light.radius=.18;light.distance=0;light.intensity=1;}
  sp.angle=1;sp.penumbra=.2;rect.width=2.434;rect.height=.108;rect.distance=0;
  const specs=[[POINT_LIGHT_DESCRIPTOR,17000,pt,packPointLightRecord,1],[SPOT_LIGHT_DESCRIPTOR,19000,sp,packSpotLightRecord,1],[RECT_AREA_LIGHT_DESCRIPTOR,21000,rect,packRectAreaLightRecord,.005]];
  for(const [d,base,light,pack,smooth] of specs){
    words[d.page_lookup_address]=base;
    for(let i=0;i<2;i++){
      setInternalLightRadiometry(light,i?{kind:"quadratic-smooth",smooth}:undefined);
      writer.position=base*4+d.page_header_size_bytes+i*d.packed_element_size_bytes;
      writeWgslValue(pack(light),writer,d.type);
    }
  }
  const g={id:1,type:GI_LIGHT_TYPE_RECT_AREA,posOrDir:[0,0,0],colorIntensity:[1,1,1],range:0,spotDir:[0,1,0],coneCos:0,penumbraCos:0,radius:1,rectRight:[1,0,0],rectHalfW:1.217,rectHalfH:.054,importance:1};
  const grid=giBuildLightGridCpu([g,{...g,id:2,quadraticSmooth:Math.fround(.005)},{...g,id:3,quadraticSmooth:1}],[0,0,0],3);
  const tags=[0,1,2].map(i=>grid.recordData[i*GI_LIGHT_GRID_RECORD_WORDS+3]);
  new Float32Array(raw).set(grid.profileData,words.length-grid.profileData.length);
  const input=device.createBuffer({size:raw.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
  const size=q.length*11*4,output=device.createBuffer({size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),readback=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  try{
    device.queue.writeBuffer(input,0,raw);
    const v=q.map(x=>"vec2f("+x[0]+","+x[1]+")").join(",");
    const code=LIGHT_DATABASE_SAMPLE_WGSL+`
@group(0) @binding(0) var<storage,read> db:array<u32>;
@group(0) @binding(1) var<storage,read_write> out:array<f32>;
const xis=array<vec2f,${q.length}>(${v});
@compute @workgroup_size(1) fn probe(@builtin(global_invocation_id) id:vec3u) {
 let i=id.x; let xi=xis[i]; let receiver=vec3f(0.0,0.0,0.5);
 let pa=sample_point_light_record(&db,0u,receiver,xi);
 let pb=sample_point_light_record(&db,1u,receiver,xi);
 let sa=sample_spot_light_record(&db,0u,receiver,xi);
 let sb=sample_spot_light_record(&db,1u,receiver,xi);
 let p=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&db,1u);
 let d=p.position+light_sample_sphere_volume(light_sample_hash_vec2_to_vec3(xi))*p.radius-receiver;
 let r=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&db,1u);
 let rd=r.position+r.right_half*(xi.x*2.0-1.0)+r.up_half*(xi.y*2.0-1.0)-receiver;
 let o=i*11u;out[o]=pa.emission.x;out[o+1u]=pb.emission.x;out[o+2u]=sa.emission.x;out[o+3u]=sb.emission.x;
 out[o+4u]=dot(d,d);out[o+5u]=dot(rd,rd);
 out[o+6u]=light_quadratic_smooth_factor(dot(rd,rd),r.quadratic_smooth);
 out[o+7u]=dot(pa.direction,pb.direction);
 out[o+8u]=light_grid_quadratic_smooth(&db,${tags[0]}.0);
 out[o+9u]=light_grid_quadratic_smooth(&db,${tags[1]}.0);
 out[o+10u]=light_grid_quadratic_smooth(&db,${tags[2]}.0);
}`;
    const module=device.createShaderModule({code,label:"R0.30 shared actual emitter sampling"});
    const errors=(await module.getCompilationInfo()).messages.filter(x=>x.type==="error");if(errors.length)throw Error(JSON.stringify(errors));
    const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"probe"}});
    const group=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:input}},{binding:1,resource:{buffer:output}}]});
    const enc=device.createCommandEncoder(),p=enc.beginComputePass();p.setPipeline(pipe);p.setBindGroup(0,group);p.dispatchWorkgroups(q.length);p.end();enc.copyBufferToBuffer(output,0,readback,0,size);device.queue.submit([enc.finish()]);
    await readback.mapAsync(GPUMapMode.READ);const a=Array.from(new Float32Array(readback.getMappedRange()));readback.unmap();
    const result=q.map((xi,i)=>{
      const [p0,p1,s0,s1,d2,rd2,rf,dir,zero,rectProfile,pointProfile]=a.slice(i*11,i*11+11);
      const pf=d2/(d2+1),rectFactor=rd2/(rd2+Math.fround(.005));
      return {xi,actualPoint:p1/p0,actualSpot:s1/s0,actualPointSampleDist2:d2,actualRectSampleDist2:rd2,actualRect:rf,expectedPoint:pf,expectedRect:rectFactor,
        centerPointFactor:.2,pointColorBaseline:p0,spotColorBaseline:s0,sameSampleDirection:dir,sparseProfileValues:[zero,rectProfile,pointProfile],packedTags:tags,
        passed:p0>0&&s0>0&&Math.abs(p1/p0-pf)<1e-5&&Math.abs(s1/s0-pf)<1e-5&&Math.abs(rf-rectFactor)<1e-5&&Math.abs(dir-1)<1e-5&&zero===0&&rectProfile===Math.fround(.005)&&pointProfile===1};
    });
    if(!result.every(x=>x.passed)||!result.some(x=>Math.abs(x.actualPoint-.2)>.02))throw Error("actual sample weighting mismatch "+JSON.stringify(result));
    return {passed:true,result,scope:"Actual shared finite point/spot sample shader and rect descriptor factor, not full demanded frame/analytic LTC"};
  }finally{if(readback.mapState==="mapped")readback.unmap();readback.destroy();output.destroy();input.destroy();}
}
