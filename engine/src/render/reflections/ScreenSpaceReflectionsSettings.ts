/** Requested directional reflections. No retired screen algorithm tuning is
 * a contract of the replacement architecture. */
export interface ScreenSpaceReflectionsSettings {readonly enabled:boolean;}
export const SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS:Readonly<ScreenSpaceReflectionsSettings>=Object.freeze({enabled:false});
export function resolveScreenSpaceReflectionsSettings(base:Readonly<ScreenSpaceReflectionsSettings>,patch:Partial<ScreenSpaceReflectionsSettings>={}):Readonly<ScreenSpaceReflectionsSettings>{
  for(const key of Object.keys(patch))if(key!=="enabled")throw new RangeError(`Unknown directional reflection setting '${key}'`);
  const enabled=patch.enabled??base.enabled;
  if(typeof enabled!=="boolean")throw new RangeError("screenSpaceReflections.enabled must be boolean");
  return enabled===base.enabled?base:Object.freeze({enabled});
}
