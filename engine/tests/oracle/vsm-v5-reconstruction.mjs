import { VSM_RECONSTRUCTION_WGSL } from "../../.test-dist/shaders/vsm_reconstruction.js";

/** Independent records exercise the production function with different camera
 * and selector anchors, and reject other faces without a fallback query. */
export async function reconstructionOracle(device) {
  const owned = [];
  const buffer = (size, usage) => {
    const b = device.createBuffer({ size, usage });
    owned.push(b);
    return b;
  };
  const guide = device.createTexture({
    size: [1, 1],
    format: "rgba32uint",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  const visibility = device.createTexture({
    size: [1, 1],
    format: "r8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  owned.push(guide, visibility);
  const constants = buffer(80, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const output = buffer(4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const readback = buffer(4, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const module = device.createShaderModule({
    code: `
struct Constants { selector:vec4f, depth_range:vec4f, pixel_instance:vec4u, position:vec4f, normal:vec4f, }
struct Settings { dimensions:vec4u, camera_position_exposure:vec4f, }
@group(0) @binding(0) var<uniform> vsm_constants:Constants;
@group(0) @binding(1) var<storage,read_write> output:f32;
var<private> settings:Settings;
${VSM_RECONSTRUCTION_WGSL}
@compute @workgroup_size(1) fn main() {
  settings=Settings(vec4u(1920u,1080u,0u,0u),vec4f(0.0,20.0,0.0,1.0));
  output=vsm_reconstruct_visibility(vsm_constants.pixel_instance.xy,vsm_constants.position.xyz,
    vsm_constants.normal.xyz,vsm_constants.pixel_instance.z);
}`
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" }
  });
  const groups = [
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: constants } },
        { binding: 1, resource: { buffer: output } }
      ]
    }),
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 18, resource: guide.createView() },
        { binding: 19, resource: visibility.createView() }
      ]
    })
  ];
  const cases = [
    {
      name: "different view and selector origins",
      pixel: 1,
      instance: 7,
      guideInstance: 7,
      normal: [0, 1, 0],
      y: 0,
      anchor: 10,
      expected: 64 / 255
    },
    {
      name: "large anchor relative plane",
      pixel: 1,
      instance: 7,
      guideInstance: 7,
      normal: [0, 1, 0],
      y: 1000000,
      anchor: 1000010,
      expected: 64 / 255
    },
    {
      name: "exact representative preserves queried value",
      pixel: 0,
      instance: 7,
      guideInstance: 7,
      normal: [1, 0, 0],
      y: 1,
      anchor: 10,
      expected: 64 / 255
    },
    {
      name: "different instance rejection",
      pixel: 1,
      instance: 8,
      guideInstance: 7,
      normal: [0, 1, 0],
      y: 0,
      anchor: 10,
      expected: 1
    },
    {
      name: "same instance different face rejection",
      pixel: 1,
      instance: 7,
      guideInstance: 7,
      normal: [1, 0, 0],
      y: 0,
      anchor: 10,
      expected: 1
    },
    {
      name: "same normal separated plane rejection",
      pixel: 1,
      instance: 7,
      guideInstance: 7,
      normal: [0, 1, 0],
      y: 1,
      anchor: 10,
      expected: 1
    },
    {
      name: "unnormalized oct plane retains distance units",
      pixel: 1,
      instance: 7,
      guideInstance: 7,
      normal: [Math.SQRT1_2, Math.SQRT1_2, 0],
      y: 0,
      anchor: 10,
      packed: 0x40004000,
      planeOffset: 10 * (16384 / 32767),
      expected: 64 / 255
    },
    {
      name: "invalid guide neutral",
      pixel: 1,
      instance: 7,
      guideInstance: 0xffffffff,
      normal: [0, 1, 0],
      y: 0,
      anchor: 10,
      expected: 1
    }
  ];
  try {
    device.queue.writeTexture({ texture: visibility }, new Uint8Array([64]), { bytesPerRow: 1 }, [1, 1]);
    for (const c of cases) {
      const bytes = new ArrayBuffer(80),
        f = new Float32Array(bytes),
        u = new Uint32Array(bytes);
      f.set([0, c.anchor, 0, 1]);
      f[7] = 1;
      u.set([c.pixel, 0, c.instance, 0], 8);
      f.set([0, c.y, 0, 0], 12);
      f.set([...c.normal, 0], 16);
      device.queue.writeBuffer(constants, 0, bytes);
      const record = new ArrayBuffer(16),
        rf = new Float32Array(record),
        ru = new Uint32Array(record);
      rf[0] = c.planeOffset ?? 10;
      ru[1] = c.packed ?? 0x7fff0000;
      ru[2] = c.guideInstance;
      device.queue.writeTexture({ texture: guide }, record, { bytesPerRow: 16 }, [1, 1]);
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      groups.forEach((g, i) => pass.setBindGroup(i, g));
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 4);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const actual = new Float32Array(readback.getMappedRange())[0];
      readback.unmap();
      if (!Number.isFinite(actual) || Math.abs(actual - c.expected) > 1e-6) {
        throw new Error(`${c.name}: ${actual} expected ${c.expected}`);
      }
    }
    return { cases: cases.map((c) => c.name), tolerance: 1e-6 };
  } finally {
    owned.forEach((r) => r.destroy());
  }
}
