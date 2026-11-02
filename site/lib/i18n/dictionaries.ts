import english from "@/content/en/site.json";
import chinese from "@/content/zh-CN/site.json";
import type { Locale } from "./config";
export type Dictionary = typeof english;
export function dictionary(locale: Locale): Dictionary {
  return locale === "en" ? english : chinese;
}
