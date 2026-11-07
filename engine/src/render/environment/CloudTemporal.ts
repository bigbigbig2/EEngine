import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import type { CloudSelection } from "./CloudResources.js";
import { CLOUD_TYPES_WGSL } from "../../shaders/clouds.js";

/** Takram varianceClipping/clipAABB scoped port, full half-grid current profile.
 * History stores unexposed optical radiance, so no exposure ratio is applied.
 * Camera+wind reprojection and depth/revision rejection are local integration. */
export class CloudTemporal {
  private readonly pipeline: PreparedComputePipeline;
  private textures: GPUTexture[] = [];
  private camera: GPUBuffer | null = null;
  private read = 0;
  private valid = false;
  private key = "";
  private time = 0;
  private pending = false;
  constructor(private readonly device: GPUDevice) {
    const code = `${PACKED_CAMERA_TYPE.wgsl_declaration}\n${CLOUD_TYPES_WGSL}
@group(0) @binding(0) var<uniform> camera:CommandEncoder;
@group(0) @binding(1) var<uniform> previous:CommandEncoder;
@group(0) @binding(2) var<uniform> cloud:CloudParameters;
@group(0) @binding(3) var current_l:texture_2d<f32>;
@group(0) @binding(4) var current_t:texture_2d<f32>;
@group(0) @binding(5) var previous_l:texture_2d<f32>;
@group(0) @binding(6) var previous_t:texture_2d<f32>;
@group(0) @binding(7) var<storage,read> demand:array<u32>;
@group(0) @binding(8) var output_l:texture_storage_2d<rgba16float,write>;
@group(0) @binding(9) var output_t:texture_storage_2d<rgba16float,write>;
@group(0) @binding(10) var<uniform> settings:vec4f;
fn clip_aabb(current:vec4f,history:vec4f,low:vec3f,high:vec3f)->vec4f {
 let centre=.5*(high+low);let extent=.5*(high-low)+1e-7;
 let delta=history-vec4f(centre,current.a);let unit=abs(delta.rgb/extent);
 let magnitude=max(unit.x,max(unit.y,unit.z));
 if magnitude>1.0 {return vec4f(centre,current.a)+delta/magnitude;}return history;
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
 let size=textureDimensions(current_l);if any(id.xy>=size){return;}
 let pixel=vec2i(id.xy);let current=textureLoad(current_l,pixel,0);let transmission=textureLoad(current_t,pixel,0);
 var result=current;var result_t=transmission;
 let uv=(vec2f(id.xy)+.5)/vec2f(size);
 let point=camera.view_projection_matrix_inverse*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),1.0,1.0);
 let direction=normalize(point.xyz/point.w-camera.transform[3].xyz);
 let world=camera.transform[3].xyz+direction*(current.a*1000.0)/(cloud.control.w*1000.0);
 let wind=vec3f(cloud.wind.x,0.0,cloud.wind.y)*settings.y/(cloud.control.w*1000.0);
 let old=previous.view_projection_matrix*vec4f(world-wind,1.0);
 let old_uv=old.xy/old.w*vec2f(.5,-.5)+.5;
 let page=demand[id.y*size.x+id.x];
 if settings.x>0.0&&old.w>0.0&&all(old_uv>=vec2f(0.0))&&all(old_uv<vec2f(1.0))&&page==0xffffffffu {
   let coord=clamp(vec2i(old_uv*vec2f(size)),vec2i(0),vec2i(size)-1);
   let history=textureLoad(previous_l,coord,0);
   let old_distance=length(world-wind-previous.transform[3].xyz)*(cloud.control.w*1000.0);
   let old_transmission=textureLoad(previous_t,coord,0);
   let same_endpoint=(transmission.a==0.0&&old_transmission.a==0.0)||
     (transmission.a>0.0&&old_transmission.a>0.0&&abs(transmission.a-old_transmission.a)<max(.01,transmission.a*.01));
   if same_endpoint&&abs(history.a*1000.0-old_distance)<max(100.0,current.a*20.0) {
     var first=current;var second=current*current;var first_t=transmission;var second_t=transmission*transmission;
     for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
       if x==0&&y==0 {continue;}
       let at=clamp(pixel+vec2i(x,y),vec2i(0),vec2i(size)-1);
       let value=textureLoad(current_l,at,0);let t=textureLoad(current_t,at,0);
       first+=value;second+=value*value;first_t+=t;second_t+=t*t;
     }}
     let mean=first/9.0;let sigma=sqrt(max(second/9.0-mean*mean,vec4f(0.0)));
     let clipped=clip_aabb(mean,history,mean.rgb-sigma.rgb,mean.rgb+sigma.rgb);
     let mean_t=first_t/9.0;let sigma_t=sqrt(max(second_t/9.0-mean_t*mean_t,vec4f(0.0)));
     let clipped_t=clamp(textureLoad(previous_t,coord,0),mean_t-sigma_t,mean_t+sigma_t);
     result=vec4f(mix(clipped.rgb,current.rgb,.15),current.a);result_t=mix(clipped_t,transmission,.15);
   }
 }
 textureStore(output_l,pixel,result);textureStore(output_t,pixel,vec4f(result_t.rgb,transmission.a));
}`;
    this.pipeline = new PreparedComputePipeline(device, {
      layout: "auto",
      compute: { entryPoint: "main", module: device.createShaderModule({ code }) },
    });
  }
  prepare(): Promise<void> {
    return this.pipeline.prepare().then(() => undefined);
  }
  encode(
    command: GPUCommandContext,
    current: readonly [GPUTexture, GPUTexture],
    table: GPUBuffer,
    camera: GPUBuffer,
    selection: CloudSelection,
    time: number,
    key: string,
    reset: boolean,
  ): readonly [GPUTexture, GPUTexture] {
    if (this.pending) throw new Error("Cloud temporal already has a pending frame");
    if (!this.textures.length) {
      for (let i = 0; i < 4; i++)
        this.textures.push(
          this.device.createTexture({
            size: [current[0].width, current[0].height],
            format: "rgba16float",
            usage:
              GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
          }),
        );
      this.camera = this.device.createBuffer({
        size: camera.size,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    const write = 1 - this.read;
    const output = [this.textures[write * 2]!, this.textures[write * 2 + 1]!] as const;
    const valid = this.valid && !reset && this.key === key && time >= this.time;
    const settings = command.allocateTransientBufferAndLoad(
      new Float32Array([Number(valid), time - this.time, 0, 0]).buffer,
      GPUBufferUsage.UNIFORM,
    );
    const pipeline = this.pipeline.requirePrepared();
    const pass = beginNativeComputePass(command, 250, { label: "Cloud/variance temporal reconstruction" });
    pass.setPipeline(pipeline);
    const resources: GPUBindingResource[] = [
      { buffer: camera },
      { buffer: this.camera! },
      { buffer: selection.parameters },
      current[0].createView(),
      current[1].createView(),
      this.textures[this.read * 2]!.createView(),
      this.textures[this.read * 2 + 1]!.createView(),
      { buffer: table },
      output[0].createView(),
      output[1].createView(),
      { buffer: settings },
    ];
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: resources.map((resource, binding) => ({ binding, resource })),
      }),
    );
    pass.dispatchWorkgroups(Math.ceil(current[0].width / 8), Math.ceil(current[0].height / 8));
    pass.end();
    command.gpu_encoder.copyBufferToBuffer(camera, 0, this.camera!, 0, camera.size);
    this.pending = true;
    command.observeSubmission({
      aborted: () => {
        this.pending = false;
      },
      submitted: () => {
        this.read = write;
        this.valid = true;
        this.key = key;
        this.time = time;
        this.pending = false;
      },
      failed: () => {
        this.valid = false;
        this.pending = false;
      },
    });
    return output;
  }
  release(done: Promise<unknown>): void {
    const textures = this.textures.splice(0),
      camera = this.camera;
    this.camera = null;
    this.valid = false;
    const release = () => {
      textures.forEach((t) => t.destroy());
      camera?.destroy();
    };
    void done.then(release, release);
  }
  destroy(): void {
    this.textures.forEach((t) => t.destroy());
    this.textures = [];
    this.camera?.destroy();
    this.camera = null;
    this.valid = false;
  }
}
