import { AppearanceGraphBuilder } from "./AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "./AppearanceMaterialDefinition.js";
import type { StandardMaterial } from "./StandardMaterial.js";
import { DrawSide, TransparencyMode } from "./enums.js";
import { AUTHORED_SKY_INPUT, attachAuthoredDirectionalSky, type AuthoredDirectionalSky } from "./InternalAuthoredDirectionalSky.js";
import { RAY_MATERIAL_INPUT } from "../shaders/native/native_ray_material_context.js";

/** The actual source author's transparent front / outward back emission,
 * with distinct primary visibility for the real hidden window instance.
 * This is a private source-material binding, not a new public material API. */
export function configureAuthoredPortalMaterial(material:StandardMaterial, profile:AuthoredDirectionalSky, cameraVisible:boolean):void{
  material.transparency_mode=TransparencyMode.AlphaTested;
  material.draw_side=DrawSide.Double;
  material.alpha_cutoff=.5;
  material.weather_response=false;
  const b=new AppearanceGraphBuilder(),one=b.constant(1),zero=b.constant(0);
  const front=b.input(RAY_MATERIAL_INPUT.front,1,"geometry",{low:0,high:1});
  const back=b.operation("subtract",one,front);
  const alpha=cameraVisible?back:b.operation("multiply",back,b.operation("subtract",one,b.input(RAY_MATERIAL_INPUT.primary,1,"geometry",{low:0,high:1})));
  const emissive=b.input(AUTHORED_SKY_INPUT,3,"geometry",{low:0,high:65504});
  for(const [name,value] of Object.entries({baseColor:b.constant([0,0,0]),alpha,metallic:zero,roughness:b.constant(1),occlusion:one,emissive,normalTS:b.constant([0,0,1]),ior:one,specularWeight:zero,specularColor:b.constant([0,0,0]),coatWeight:zero,coatRoughness:b.constant(.1),coatNormalTS:b.constant([0,0,1])}))b.output(name,value);
  material.appearance_definition=new AppearanceMaterialDefinition(attachAuthoredDirectionalSky(b.build(),profile));
}
