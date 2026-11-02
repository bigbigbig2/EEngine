export const locales = ["en", "zh-CN"] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = "zh-CN";
export function isLocale(value: string): value is Locale {
  return locales.includes(value as Locale);
}
export function switchLocale(pathname: string, locale: Locale) {
  return pathname.replace(/^\/(en|zh-CN)(?=\/|$)/, "/" + locale);
}
