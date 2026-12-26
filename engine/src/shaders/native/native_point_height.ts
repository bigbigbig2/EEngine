import type {CompiledAppearanceGraph} from "../../material/AppearanceGraphCompiler.js";
import {operationWgsl} from "../appearance_operations.js";
import {AUTHORED_NOISE_GRADIENT_WGSL} from "../../material/InternalAuthoredProcedural.js";

/** Private intrinsic point-height scalar IR. x=value, yz=actual tangent derivatives.
 * Only height ancestry carries dual values; finite-footprint Native remains intact. */
const DUAL=/* wgsl */ `
struct NativePointSample{value:vec4f,dx:vec4f,dy:vec4f,valid:bool}
var<private> native_point_height_valid:bool;
fn ph_add(a:vec3f,b:vec3f)->vec3f{return a+b;}
fn ph_subtract(a:vec3f,b:vec3f)->vec3f{return a-b;}
fn ph_multiply(a:vec3f,b:vec3f)->vec3f{return vec3f(a.x*b.x,a.yz*b.x+b.yz*a.x);}
fn ph_divide(a:vec3f,b:vec3f)->vec3f{
 if b.x==0.0{native_point_height_valid=false;return vec3f(0.0);}
 return vec3f(a.x/b.x,(a.yz*b.x-b.yz*a.x)/(b.x*b.x));
}
fn ph_min(a:vec3f,b:vec3f)->vec3f{if a.x==b.x&&any(a.yz!=b.yz){native_point_height_valid=false;}return select(b,a,a.x<=b.x);}
fn ph_max(a:vec3f,b:vec3f)->vec3f{if a.x==b.x&&any(a.yz!=b.yz){native_point_height_valid=false;}return select(b,a,a.x>=b.x);}
fn ph_clamp(a:vec3f,b:vec3f,c:vec3f)->vec3f{return ph_max(b,ph_min(a,c));}
fn ph_mix(a:vec3f,b:vec3f,c:vec3f)->vec3f{return ph_add(ph_multiply(a,ph_subtract(vec3f(1.0,0.0,0.0),c)),ph_multiply(b,c));}
fn ph_sin(a:vec3f)->vec3f{return vec3f(sin(a.x),cos(a.x)*a.yz);}
fn ph_cos(a:vec3f)->vec3f{return vec3f(cos(a.x),-sin(a.x)*a.yz);}
fn ph_abs(a:vec3f)->vec3f{if a.x==0.0&&any(a.yz!=vec2f(0.0)){native_point_height_valid=false;}return vec3f(abs(a.x),sign(a.x)*a.yz);}
fn ph_sqrt(a:vec3f)->vec3f{if a.x<=0.0{native_point_height_valid=false;return vec3f(0.0);}let v=sqrt(a.x);return vec3f(v,a.yz/(2.0*v));}
fn ph_pow(a:vec3f,b:vec3f)->vec3f{if a.x<=0.0{native_point_height_valid=false;return vec3f(0.0);}let v=pow(a.x,b.x);return vec3f(v,v*(b.x*a.yz/a.x+log(a.x)*b.yz));}
fn ph_srgb(a:vec3f)->vec3f{
 if a.x==0.04045&&any(a.yz!=vec2f(0.0)){native_point_height_valid=false;}
 if a.x<=0.04045{return a/12.92;}
 let v=(a.x+0.055)/1.055;return vec3f(pow(v,2.4),a.yz*(2.4/1.055)*pow(v,1.4));
}
fn ph_saturation(r:vec3f,g:vec3f,b:vec3f,s:vec3f,ch:vec3f)->vec3f{
 if any(ch.yz!=vec2f(0.0))||!(ch.x>=0.0&&ch.x<=2.0){native_point_height_valid=false;return vec3f(0.0);}
 var colors=array<vec3f,3>(r,g,b);let c=colors[u32(ch.x)];
 // Gray source with a common derivative is a well-defined identity branch.
 if r.x==g.x&&g.x==b.x {if any(r.yz!=g.yz)||any(g.yz!=b.yz){native_point_height_valid=false;}return c;}
 let mx=ph_max(r,ph_max(g,b));let mn=ph_min(r,ph_min(g,b));let d=mx-mn;
 if mx.x==0.0{native_point_height_valid=false;return c;}
 let old=ph_divide(d,mx);
 let sat=ph_clamp(ph_multiply(old,s),vec3f(0.0),vec3f(1.0,0.0,0.0));
 return ph_max(vec3f(0.0),ph_subtract(mx,ph_multiply(mx-c,ph_divide(sat,old))));
}
`;
const CURVE=/* wgsl */ `
fn ph_curve(base:u32,slot:u32,a:vec3f)->vec3f{
 let low=native_material_constant(base,slot);let high=native_material_constant(base,slot+1u);
 let extrap=native_material_constant(base,slot+2u)>0.0;let data=slot+3u;
 let u=(a.x-low)/(high-low);let x=clamp(u,0.0,1.0)*256.0;let i=min(255u,u32(x));
 let slope=native_material_constant(base,data+i+1u)-native_material_constant(base,data+i);
 var d=slope;
 if u<0.0||u>1.0 {if !extrap{d=0.0;}}
 else if x==floor(x)&&any(a.yz!=vec2f(0.0)){
   let left=select(0.0,native_material_constant(base,data+i)-native_material_constant(base,data+max(i,1u)-1u),i>0u);
   if x==0.0{if !extrap&&slope!=0.0{native_point_height_valid=false;}}
   else if x==256.0{if !extrap&&slope!=0.0{native_point_height_valid=false;}}
   else if left!=slope{native_point_height_valid=false;}
 }
 return vec3f(native_material_source_curve(base,slot,a.x),a.yz*(256.0/(high-low))*d);
}
`;
const NOISE=/* wgsl */ `
fn ph_noise(x:vec3f,y:vec3f,z:vec3f,s:vec3f,d:vec3f,r:vec3f,l:vec3f,c:vec3f)->vec3f{
 if any(s.yz!=vec2f(0.0))||any(d.yz!=vec2f(0.0))||any(r.yz!=vec2f(0.0))||any(l.yz!=vec2f(0.0))||any(c.yz!=vec2f(0.0)){native_point_height_valid=false;return vec3f(0.0);}
 let n=ee_source_noise_fbm_gradient(vec3f(x.x,y.x,z.x),s.x,d.x,r.x,l.x,c.x);
 if !ee_source_noise_gradient_valid(n){native_point_height_valid=false;return vec3f(0.0);}
 return vec3f(n.x,n.y*x.yz+n.z*y.yz+n.w*z.yz);
}
`;
type Info={heightOutputs:ReadonlySet<string>;constantExpr:ReadonlyMap<number,string>;inputSlots:ReadonlyMap<string,number>;
 transformSlots:readonly number[];curveSlots:ReadonlyMap<string,number>;width:number};
export function nativePointHeightWgsl(graph:CompiledAppearanceGraph,info:Info):{source:string;samples:readonly number[]}{
 const ancestors=new Set<number>(),todo=[...info.heightOutputs].flatMap(name=>[...(graph.outputs[name]??[])]);
 while(todo.length){const id=todo.pop()!;if(ancestors.has(id))continue;ancestors.add(id);todo.push(...graph.instructions[id]!.args);}
 // Differentiate only instructions depending on true spatial source inputs.
 const spatial:boolean[]=[];
 for(const n of graph.instructions){
   spatial.push(n.kind==="input"?["uv0","uv1","vertexColor","_eeSourceObjectPosition"].includes(n.input!):
     n.kind==="constant"||n.kind==="parameter"?false:n.args.some(id=>spatial[id]));
 }
 const requiredSamples=new Set<number>();
 for(const ref of ancestors){const n=graph.instructions[ref]!;if(n.kind==="texture"&&spatial[ref])requiredSamples.add(n.sample!);}
 const derivative=(id:number)=>ancestors.has(id)&&spatial[id];
 const lines:string[]=["  native_point_height_valid=true;"],samples=new Set<number>();
 const p=(id:number)=>"ph_"+id;
 const value=(id:number)=>p(id)+".x";
 const zero=(v:string)=>"vec3f("+v+",0.0,0.0)";
 const ch="xyzw";
 for(const [id,node] of graph.instructions.entries()){
  let expr:string;
  if(node.kind==="constant"||node.kind==="parameter")expr=zero(info.constantExpr.get(id)!);
  else if(node.kind==="input"){
    const slot=info.inputSlots.get(node.input!);
    if(slot===undefined){lines.push("  native_point_height_valid=false;");expr="vec3f(0.0)";}
    else{
      const field=ch[node.channel!],center="inputs.center["+slot+"u]."+field;
      expr=derivative(id)?"vec3f("+center+",inputs.x["+slot+"u]."+field+",inputs.y["+slot+"u]."+field+")":zero(center);
    }
  }else if(node.kind==="texture"){
    const i=node.sample!,q=graph.samples[i]!,slot=info.transformSlots[i]!,name="ph_sample_"+i;
    if(!samples.has(i)){
      samples.add(i);
      const k=(n:number)=>"native_material_constant(material_base,"+(slot+n)+"u)";
      const rot="vec2f("+k(4)+","+k(5)+")",scale="vec2f("+k(2)+","+k(3)+")",offset="vec2f("+k(0)+","+k(1)+")";
      const uv=(channel:string)=>"vec2f("+p(q.uv[0])+"."+channel+","+p(q.uv[1])+"."+channel+")";
      lines.push("  let "+name+"=native_material_sample_point_"+i+"(material_base,"+offset+"+native_material_rotate("+uv("x")+"*"+scale+","+rot+"),native_material_rotate("+uv("y")+"*"+scale+","+rot+"),native_material_rotate("+uv("z")+"*"+scale+","+rot+"));");
      lines.push("  if !"+name+".valid{native_point_height_valid=false;}");
    }
    const field="rgba"[node.channel!];
    expr=derivative(id)?"vec3f("+name+".value."+field+","+name+".dx."+field+","+name+".dy."+field+")":zero(name+".value."+field);
  }else if(node.kind==="product"||node.kind==="normal-product"){
    const read=graph.productReads?.[node.product!],v=read?.field.constant?.[node.channel!];
    if(node.kind==="product"&&v!==undefined)expr=zero(String(v));
    else{lines.push("  native_point_height_valid=false;");expr="vec3f(0.0)";}
  }else{
    const op=node.op!,args=node.args.map(p);
    if(op==="source-curve"){
      const slot=info.curveSlots.get(JSON.stringify(node.sourceCurve))!;
      expr=derivative(id)?"ph_curve(material_base,"+slot+"u,"+args[0]+")":zero("native_material_source_curve(material_base,"+slot+"u,"+value(node.args[0]!)+")");
    }else if(!derivative(id))expr=zero(operationWgsl(op,node.args.map(value)));
    else{
      const name=op==="source-noise-fbm"?"noise":op==="source-saturation"?"saturation":op==="source-srgb"?"srgb":op;
      expr="ph_"+name+"("+args.join(",")+")";
    }
  }
  lines.push("  let "+p(id)+"="+expr+";");
  if(ancestors.has(id))lines.push("  if !all(abs("+p(id)+")<=vec3f(3.402823466e38)){native_point_height_valid=false;}");
 }
 const result:string[]=[];
 for(const [name,refs] of Object.entries(graph.outputs))for(const id of refs){
  result.push(value(id));if(info.heightOutputs.has(name))result.push(p(id)+".y",p(id)+".z");
 }
 const source=DUAL+(info.curveSlots.size?CURVE:"")+(graph.instructions.some(n=>n.op==="source-noise-fbm")?AUTHORED_NOISE_GRADIENT_WGSL+NOISE:"")+
   "fn native_material_evaluate_point(material_base:u32,inputs:NativeMaterialInputs)->array<f32,"+info.width+">{\n"+lines.join("\n")+"\nreturn array<f32,"+info.width+">("+result.join(",")+");\n}\n";
 return {source,samples:Object.freeze([...requiredSamples].sort((a,b)=>a-b))};
}
