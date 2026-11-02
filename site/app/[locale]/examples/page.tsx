import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isLocale } from "@/lib/i18n/config";
import { dictionary } from "@/lib/i18n/dictionaries";
import { featuredIds, getExamples } from "@/lib/examples/registry";
import { ExampleGallery } from "@/components/examples/gallery";

export async function generateMetadata({
  params
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  if (!isLocale(locale)) return {};
  return {
    title: dictionary(locale).nav.examples,
    description: dictionary(locale).gallery.description,
    alternates: {
      canonical: `/${locale}/examples`,
      languages: { en: "/en/examples", "zh-CN": "/zh-CN/examples" }
    },
    openGraph: { images: ["/media/examples/sponza/poster.avif"], locale }
  };
}

export default async function ExamplesPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const copy = dictionary(locale).gallery;
  return (
    <main id="main" className="container gallery-page">
      <header className="gallery-page-heading">
        <span className="eyebrow mono">{copy.eyebrow}</span>
        <h1>{copy.title}</h1>
        <p>{copy.description}</p>
      </header>
      <ExampleGallery examples={getExamples(locale)} featuredIds={featuredIds} locale={locale} />
    </main>
  );
}
