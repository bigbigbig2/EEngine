/** Requested capability, not an algorithm profile or a render-completion claim. */
export interface GlobalIlluminationSettings { readonly enabled:boolean; }
export const GLOBAL_ILLUMINATION_DEFAULTS:GlobalIlluminationSettings=Object.freeze({enabled:false});
export function globalIlluminationSettings(patch:Partial<GlobalIlluminationSettings>={},base:GlobalIlluminationSettings=GLOBAL_ILLUMINATION_DEFAULTS):GlobalIlluminationSettings{
  for(const key of Object.keys(patch))if(key!=="enabled")throw new RangeError(`Unknown global illumination setting '${key}'`);
  const enabled=patch.enabled??base.enabled;
  if(typeof enabled!=="boolean")throw new RangeError("globalIllumination.enabled must be boolean");
  return enabled===base.enabled?base:Object.freeze({enabled});
}
