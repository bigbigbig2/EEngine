import type { StandardMaterial } from "./StandardMaterial.js";

// Internal notification context, not an authored material field or a public
// shader ABI. Nested notifications restore their own exact mutation cause.
const opticalValueNotification=new WeakMap<StandardMaterial,boolean>();
export function notifyNativeMaterialValue(material:StandardMaterial,opticalValueOnly:boolean,notify:()=>void):void{
  const previous=opticalValueNotification.get(material);
  opticalValueNotification.set(material,opticalValueOnly);
  try{notify();}finally{
    if(previous===undefined)opticalValueNotification.delete(material);
    else opticalValueNotification.set(material,previous);
  }
}

/** Material owns direct field/component notifications. Each scene subscribes
 * once and detaches on retirement, without replacing the authored accessors. */
export function observeNativeMaterial(material: StandardMaterial, changed: (opticalValueOnly:boolean)=>void): () => void {
  const listener=()=>changed(opticalValueNotification.get(material)===true);
  material.onChanged.add(listener);
  return ()=>material.onChanged.remove(listener);
}
