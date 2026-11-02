import examples from "./generated.json";
import presentation from "./presentation.json";
import media from "./media.json";
import english from "@/content/en/examples.json";
import chinese from "@/content/zh-CN/examples.json";
import type { Locale } from "@/lib/i18n/config";

export type Category = "all" | keyof typeof presentation.categories;
export type ExampleCardModel = {
  id: string;
  title: string;
  description: string;
  tags: string[];
  kind: "integrated" | "module";
  categories: Category[];
  poster: string | null;
  experimental: boolean;
  userModel: boolean;
  sourceUrl: string;
  runtimeUrl: string;
};

export const categoryIds: Category[] = [
  "all",
  "integrated",
  "geometry",
  "lighting",
  "gi",
  "reflections",
  "atmosphere",
  "temporal",
  "basics"
];
export const featuredIds = presentation.featured;

export function getExamples(locale: Locale): ExampleCardModel[] {
  const copy = locale === "en" ? english : chinese;
  const origin = process.env.NEXT_PUBLIC_EXAMPLES_ORIGIN ?? "http://localhost:5173";
  const target = new URL(origin);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("NEXT_PUBLIC_EXAMPLES_ORIGIN must be an HTTP(S) origin");
  }
  return examples
    .filter((example) => !presentation.hidden.includes(example.id))
    .sort((a, b) => presentation.order.indexOf(a.id) - presentation.order.indexOf(b.id))
    .map((example) => {
      const localized = copy[example.id as keyof typeof copy];
      if (!localized) throw new Error(`Missing example translation: ${locale}/${example.id}`);
      const image = media[example.id as keyof typeof media];
      return {
        id: example.id,
        ...localized,
        tags: example.tags,
        kind: example.kind as "module" | "integrated",
        categories: (Object.entries(presentation.categories) as [Category, string[]][])
          .filter(([, ids]) => ids.includes(example.id))
          .map(([id]) => id),
        poster: image?.poster ?? null,
        experimental: example.tags.some((tag) => ["scgi", "gi", "surface-cache"].includes(tag)),
        userModel: example.id === "forest",
        sourceUrl: `https://github.com/bigbigbig2/EEngine/tree/master/${example.source}`,
        runtimeUrl: new URL(example.route, target.origin).href
      };
    });
}
