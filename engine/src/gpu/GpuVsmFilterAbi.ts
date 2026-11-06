/** Fixed execution profiles. No runtime timing or scene-dependent switching. */
export const VSM_PROFILES = { fast: 0, quality: 1 } as const;
export type VsmQuality = keyof typeof VSM_PROFILES;
