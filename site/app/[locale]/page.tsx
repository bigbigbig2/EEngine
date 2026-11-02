import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ArrowDown, ArrowRight, ArrowUpRight } from "lucide-react";
import { codeToHtml } from "shiki";
import { isLocale } from "@/lib/i18n/config";
import { dictionary } from "@/lib/i18n/dictionaries";
import { getExamples, featuredIds } from "@/lib/examples/registry";
import { firstSceneCode } from "@/lib/content/systems";
import { architectureUrl, docsUrl, githubUrl, publicApiUrl } from "@/lib/routes";
import { Button } from "@/components/ui/button";
import { CoreSystems } from "@/components/home/systems";
import { Reveal } from "@/components/home/reveal";
import { PipelineGraph } from "@/components/home/pipeline-graph";
import { CodeSample } from "@/components/home/code-sample";
import { ExampleCard, GalleryLink } from "@/components/examples/example-card";

export async function generateMetadata({
  params
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  if (!isLocale(locale)) return {};
  return {
    title: locale === "en" ? "GPU-First WebGPU Rendering Engine" : "GPU-first WebGPU 实时渲染引擎",
    description: dictionary(locale).hero.description,
    alternates: { canonical: `/${locale}`, languages: { en: "/en", "zh-CN": "/zh-CN" } },
    openGraph: { images: ["/media/examples/sponza/poster.avif"], locale, type: "website" }
  };
}

export default async function HomePage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const copy = dictionary(locale);
  const examples = getExamples(locale);
  const code = await codeToHtml(firstSceneCode, {
    lang: "typescript",
    theme: {
      name: "graphite",
      colors: { "editor.background": "#0b0b0b", "editor.foreground": "#c4c4c4" },
      settings: [
        { settings: { foreground: "c4c4c4" } },
        { scope: ["keyword", "storage"], settings: { foreground: "f5f5f5" } },
        { scope: ["string"], settings: { foreground: "b7b7b7" } },
        { scope: ["comment"], settings: { foreground: "6f6f6f" } }
      ]
    }
  });
  return (
    <main id="main">
      <section className="hero container" aria-labelledby="hero-title">
        <div className="hero-copy">
          <div className="eyebrow mono">
            <span className="live-dot" />
            {copy.hero.eyebrow}
          </div>
          <h1 id="hero-title">{copy.hero.title}</h1>
          <p className="hero-strap">{copy.hero.strap}</p>
          <p className="hero-description">{copy.hero.description}</p>
          <div className="hero-buttons">
            <Button asChild>
              <Link href={`/${locale}/examples`}>
                {copy.hero.explore}
                <ArrowRight size={17} />
              </Link>
            </Button>
            <a className="text-link" href={architectureUrl} target="_blank" rel="noreferrer">
              {copy.hero.architecture}
              <ArrowUpRight size={16} />
            </a>
          </div>
          <div className="hero-status mono">
            <span className="status-square" />
            {copy.hero.preview}
          </div>
        </div>
        <div className="hero-media">
          <img
            src="/media/examples/sponza/poster.avif"
            alt={copy.hero.caption}
            width={1280}
            height={720}
            fetchPriority="high"
          />
          <div className="hero-media-top mono">
            <span>EENGINE / SPONZA</span>
            <span>WEBGPU</span>
          </div>
          <div className="hero-media-bottom">
            <span className="mono">01 / NATIVE SURFACE</span>
            <p>{copy.hero.mediaNote}</p>
          </div>
          <div className="media-registration top-left" aria-hidden="true" />
          <div className="media-registration bottom-right" aria-hidden="true" />
        </div>
        <a href="#systems" className="hero-scroll mono">
          {copy.hero.scroll}
          <ArrowDown size={14} />
        </a>
      </section>
      <section className="architecture-statement container">
        <span className="eyebrow mono">{copy.statement.label}</span>
        <div>
          <h2>{copy.statement.title}</h2>
          <p>{copy.statement.text}</p>
        </div>
      </section>
      <section id="systems" className="section container">
        <Reveal>
          <div className="section-heading">
            <div>
              <span className="eyebrow mono">{copy.systems.eyebrow}</span>
              <h2>{copy.systems.title}</h2>
            </div>
            <p>{copy.systems.description}</p>
          </div>
          <CoreSystems locale={locale} />
        </Reveal>
      </section>
      <section className="section featured-section container">
        <Reveal>
          <div className="section-heading">
            <div>
              <span className="eyebrow mono">{copy.featured.eyebrow}</span>
              <h2>{copy.featured.title}</h2>
            </div>
            <div>
              <p>{copy.featured.description}</p>
              <GalleryLink locale={locale}>{copy.featured.all}</GalleryLink>
            </div>
          </div>
          <div className="featured-grid">
            {examples
              .filter((example) => featuredIds.includes(example.id))
              .map((example) => (
                <ExampleCard key={example.id} example={example} locale={locale} featured />
              ))}
          </div>
        </Reveal>
      </section>
      <section id="pipeline" className="section pipeline-section container">
        <Reveal>
          <div className="section-heading">
            <div>
              <span className="eyebrow mono">{copy.pipeline.eyebrow}</span>
              <h2>{copy.pipeline.title}</h2>
            </div>
            <p>{copy.pipeline.description}</p>
          </div>
          <PipelineGraph locale={locale} />
        </Reveal>
        <a className="text-link pipeline-source" href={architectureUrl} target="_blank" rel="noreferrer">
          {copy.hero.architecture}
          <ArrowUpRight size={16} />
        </a>
      </section>
      <section className="section library-preview container">
        <div className="catalog-heading">
          <h2>{copy.gallery.catalog}</h2>
          <GalleryLink locale={locale}>{copy.featured.all}</GalleryLink>
        </div>
        <div className="preview-grid">
          {examples
            .filter((example) => ["xegtao-living-room", "forest", "sky-atmosphere"].includes(example.id))
            .map((example) => (
              <ExampleCard key={example.id} example={example} locale={locale} />
            ))}
        </div>
      </section>
      <section className="section code-section container">
        <div className="code-intro">
          <span className="eyebrow mono">{copy.code.eyebrow}</span>
          <h2>{copy.code.title}</h2>
          <p>{copy.code.description}</p>
          <a className="text-link" href={publicApiUrl} target="_blank" rel="noreferrer">
            {copy.code.source}
            <ArrowUpRight size={16} />
          </a>
          <p className="code-note">{copy.code.note}</p>
        </div>
        <CodeSample locale={locale} html={code} />
      </section>
      <section className="final-cta container">
        <div className="mono cta-grid-label">EENGINE / PUBLIC PREVIEW</div>
        <h2>{copy.cta.title}</h2>
        <p>{copy.cta.text}</p>
        <div>
          <Button asChild>
            <a href={githubUrl} target="_blank" rel="noreferrer">
              {copy.cta.github}
              <ArrowUpRight size={16} />
            </a>
          </Button>
          <Button asChild variant="outline">
            <a href={docsUrl} target="_blank" rel="noreferrer">
              {copy.cta.docs}
              <ArrowUpRight size={16} />
            </a>
          </Button>
        </div>
      </section>
    </main>
  );
}
