import { chromium } from "playwright-core";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { installVsmAuditObserver } from "./observer.mjs";
const directory = resolve(import.meta.dirname, "../../../.local/validation/vsm-audit-2026-11-11");
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"]
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.setDefaultTimeout(180000);
await page.addInitScript(installVsmAuditObserver);
const result = { errors: [], probes: [] };
try {
  await writeFile(
    resolve(directory, "blocker-probe-invalid.json"),
    await (await import("node:fs/promises")).readFile(resolve(directory, "blocker-probe.json"))
  );
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
page.on("pageerror", (error) => result.errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") result.errors.push(message.text());
});
try {
  await page.goto(
    "http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=contact&profile=isolated&devtools=0"
  );
  await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
  for (const size of [0, 1, 4]) {
    await page.evaluate(
      (size) => window.vsmLab.setVsmSettings({ filterMode: "soft-pcss", lightSize: size }),
      size
    );
    await page.evaluate(() => window.vsmLab.capture({ frames: 24, warmup: 32 }));
    const probe = await page.evaluate(async () => {
      const lab = window.vsmLab,
        observer = window.vsmAuditObserver,
        device = observer.device;
      const { vsmSamplingWgsl } =
        await import("/@fs/D:/code/EEngine - 副本/engine/src/shaders/vsm_sampling.ts");
      const constants = [...observer.buffers].find(([label]) => label.endsWith("/pageConstants"))[1];
      const descriptors = [...observer.buffers].find(([label]) => label.endsWith("/samplingDescriptors"))[1];
      const atlas = [...observer.textures].find(
        ([label]) => label.startsWith("VSM/") && label.endsWith("/depth-atlas")
      )[1];
      const point = [-0.7, 0, 0.49];
      const output = device.createBuffer({
        label: "Probe/output",
        size: 512,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      const readback = device.createBuffer({
        label: "Probe/readback",
        size: 512,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const code = `struct GpuPrimitiveTypeTable { direction: vec3f, }
    @group(0) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
    @group(0) @binding(1) var vsm_atlas_depth: texture_depth_2d;
    @group(0) @binding(2) var vsm_atlas_sampler: sampler;
    @group(0) @binding(3) var<storage,read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
    @group(0) @binding(4) var<storage,read_write> out: array<vec4f>;
    ${vsmSamplingWgsl(false, "soft-pcss")}
    @compute @workgroup_size(1) fn main(){
     let world=vec3f(${point.map((value) => value.toFixed(8)).join(",")});
     let light=(vsm_constants.light_view*vec4f(world,1.0)).xyz;
     let query=vsm_query_directional(light.xy,length(world-vsm_constants.selector.xyz));
     let texel=vsm_constants.clip_origin_extent[query.level].z/4096.0*exp2(f32(query.entry.mip));
     let depth_per_texel=texel*vsm_constants.depth_range.z;
     let sun=vec3f(0.6087486029925937,0.6691306063588582,-0.4262503606900437);
     let gradient=vsm_receiver_plane_gradient(vec3f(0.0,1.0,0.0),depth_per_texel);
     let reference=(vsm_constants.depth_range.y-light.z)*vsm_constants.depth_range.z+(vsm_constants.filter_params.y+vsm_constants.filter_params.x*(1.0-sun.y))*depth_per_texel;
     let size=vsm_constants.filter_params.w;
     vsm_prepare_filter_context(query,light.xy);
     let blocker=vsm_search_for_blockers(query,light.xy,reference,gradient,texel,size);
     out[0]=vec4f(blocker,reference,texel);out[1]=vec4f(f32(query.level),f32(query.entry.mip),f32(query.status),vsm_sample_point(query,light.xy,reference,gradient));
     for(var index=0u;index<8u;index++){
      let offset=D3D_SAMPLE_POINT_POSITIONS[index]*size/max(texel,1e-5);
      let stored=vsm_sample_depth_offset(query,light.xy,offset);let tap_reference=reference+dot(offset,gradient);
      let tap_light=light.xy+offset*texel;let cross=vsm_lookup(query.level,tap_light,query.entry.mip);
      out[index+2u]=vec4f(offset,stored,tap_reference);out[index+10u]=vec4f(f32(cross.status),tap_light,0.0);
     }
    }`;
      const module = device.createShaderModule({ code });
      const info = await module.getCompilationInfo();
      if (info.messages.some((message) => message.type === "error"))
        throw new Error(JSON.stringify(info.messages));
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" }
      });
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: constants } },
          { binding: 1, resource: atlas.createView() },
          { binding: 3, resource: { buffer: descriptors } },
          { binding: 4, resource: { buffer: output } }
        ]
      });
      const encoder = device.createCommandEncoder({ label: "Audit isolated blocker oracle" });
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 512);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const values = Array.from(new Float32Array(readback.getMappedRange()));
      readback.unmap();
      output.destroy();
      readback.destroy();
      return { point, settings: lab.report().conditions.renderer.settings, values };
    });
    result.probes.push(probe);
    console.log(size, probe.values.slice(0, 8));
  }
  await page.evaluate(() => window.vsmLab.release());
} catch (error) {
  result.fatal = error.stack;
  console.error(error);
} finally {
  await writeFile(resolve(directory, "blocker-probe.json"), JSON.stringify(result, null, 2));
  await browser.close();
}
