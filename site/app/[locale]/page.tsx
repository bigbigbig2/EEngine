import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ArrowRight, ArrowUpRight, Check } from "lucide-react";
import { codeToHtml } from "shiki";
import { isLocale } from "@/lib/i18n/config";
import { dictionary } from "@/lib/i18n/dictionaries";
import { getExamples, featuredIds } from "@/lib/examples/registry";
import { firstSceneCode } from "@/lib/content/systems";
import { loadDiagramSvg } from "@/lib/content/diagrams";
import {
  capabilityDeepDives,
  comparisonRows,
  heroMilestones,
  specMatrix,
  t
} from "@/lib/content/flagship";
import { architectureUrl, docsUrl, githubUrl, publicApiUrl } from "@/lib/routes";
import { Button } from "@/components/ui/button";
import { Reveal } from "@/components/home/reveal";
import { CodeSample } from "@/components/home/code-sample";
import { VectorCanvas } from "@/components/home/vector-canvas";
import { ExampleCard, GalleryLink } from "@/components/examples/example-card";

export async function generateMetadata({
  params
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  if (!isLocale(locale)) return {};
  return {
    title:
      locale === "en"
        ? "EEngine — Next-Gen WebGPU 3D Rendering Engine"
        : "EEngine — 浏览器原生次世代 WebGPU 3D 渲染引擎",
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
  const featured = examples.filter((example) => featuredIds.includes(example.id));

  const engineArchSvg = loadDiagramSvg("/diagrams/engine-architecture.svg");
  const renderPipelineSvg = loadDiagramSvg("/diagrams/render-pipeline.svg");
  const deepDiveSvgs = capabilityDeepDives.map((item) => loadDiagramSvg(item.diagram));

  const code = await codeToHtml(firstSceneCode, {
    lang: "typescript",
    theme: {
      name: "graphite-crimson-ember",
      colors: { "editor.background": "#090a0e", "editor.foreground": "#d8dce6" },
      settings: [
        { settings: { foreground: "#d8dce6" } },
        { scope: ["keyword", "storage"], settings: { foreground: "#ffffff", fontStyle: "bold" } },
        { scope: ["entity.name.function", "support.function"], settings: { foreground: "#f58479" } },
        { scope: ["string"], settings: { foreground: "#d5c4c7" } },
        { scope: ["constant.numeric"], settings: { foreground: "#f0a098" } },
        { scope: ["comment"], settings: { foreground: "#838896" } }
      ]
    }
  });

  return (
    <main id="main" className="flagship-main">
      <div className="studio-keylight" aria-hidden="true" />

      {/* =====================================================================
          HERO · APPLE PRO SHOWREEL COVER + KEYNOTE MILESTONES
          ===================================================================== */}
      <section className="hero-section container" aria-labelledby="hero-title">
        <div className="hero-copy">
          <div className="eyebrow-pill mono">
            <span className="live-dot" aria-hidden="true" />
            {copy.hero.eyebrow}
          </div>
          <h1 id="hero-title" className="display-title">
            {copy.hero.title}
          </h1>
          <p className="hero-description">{copy.hero.description}</p>
          <div className="hero-actions">
            <Button asChild>
              <Link href={`/${locale}/examples`}>
                {copy.hero.explore}
                <ArrowRight size={16} />
              </Link>
            </Button>
            <Button asChild variant="outline">
              <a href="#architecture">{copy.hero.architecture}</a>
            </Button>
          </div>
        </div>

        <div className="hero-media showreel-frame">
          <img
            src="/media/examples/sponza/poster.avif"
            alt={copy.hero.caption}
            width={1280}
            height={720}
            fetchPriority="high"
          />
          <div className="showreel-vignette" aria-hidden="true" />
          <div className="showreel-top mono">
            <span className="glass-pill">
              <span className="live-dot" aria-hidden="true" />
              {copy.hero.badge}
            </span>
            <span className="glass-pill">{copy.hero.slotHint}</span>
          </div>
          <div className="showreel-bottom">
            <h2>{copy.hero.mediaTitle}</h2>
            <p>{copy.hero.mediaNote}</p>
          </div>
        </div>

        <div className="keynote-metrics">
          {heroMilestones.map((item) => (
            <div key={item.value} className="metric-item">
              <div className="metric-val mono">
                {item.value}
                {item.unit && <small>{t(item.unit, locale)}</small>}
              </div>
              <div className="metric-label">{t(item.label, locale)}</div>
              <div className="metric-sub mono">{t(item.sub, locale)}</div>
            </div>
          ))}
        </div>
      </section>

      {/* =====================================================================
          01 · ARCHITECTURAL COMPARISON (ELEVATED RIGHT BELOW HERO)
          ===================================================================== */}
      <section id="comparison" className="chapter container">
        <Reveal>
          <div className="chapter-head">
            <div>
              <span className="eyebrow mono">
                <i aria-hidden="true" />
                {copy.comparison.eyebrow}
              </span>
              <h2 className="chapter-title">{copy.comparison.title}</h2>
              <p className="chapter-desc">{copy.comparison.description}</p>
            </div>
          </div>

          <div className="comparison-board" role="region" aria-label={copy.comparison.title}>
            <div className="cmp-head" aria-hidden="true">
              <div className="cmp-cell cmp-axis-col mono">{copy.comparison.colAxis}</div>
              <div className="cmp-cell mono">{copy.comparison.colWebgl}</div>
              <div className="cmp-cell mono">{copy.comparison.colDesktop}</div>
              <div className="cmp-cell cmp-eengine-head">
                <span>{copy.comparison.colEengine}</span>
                <em className="mono">{copy.comparison.badge}</em>
              </div>
            </div>

            <div className="cmp-body">
              {comparisonRows.map((row) => (
                <div key={row.axis[0]} className="cmp-row">
                  <div className="cmp-cell cmp-axis-col">
                    <span className="cmp-mobile-tag mono">{copy.comparison.colAxis}</span>
                    <strong>{t(row.axis, locale)}</strong>
                  </div>
                  <div className="cmp-cell cmp-muted">
                    <span className="cmp-mobile-tag mono">{copy.comparison.colWebgl}</span>
                    <p>{t(row.webgl, locale)}</p>
                  </div>
                  <div className="cmp-cell cmp-desktop">
                    <span className="cmp-mobile-tag mono">{copy.comparison.colDesktop}</span>
                    <p>{t(row.desktop, locale)}</p>
                  </div>
                  <div className="cmp-cell cmp-eengine">
                    <span className="cmp-mobile-tag mono">
                      {copy.comparison.colEengine} · {copy.comparison.badge}
                    </span>
                    <p>
                      <Check size={14} aria-hidden="true" className="cmp-check" />
                      <span>{t(row.eengine, locale)}</span>
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </Reveal>
      </section>

      {/* =====================================================================
          02 · FULL-STACK SYSTEM ARCHITECTURE (INTERACTIVE VECTOR CANVAS)
          ===================================================================== */}
      <section id="architecture" className="chapter container">
        <Reveal>
          <div className="chapter-head">
            <div>
              <span className="eyebrow mono">
                <i aria-hidden="true" />
                {copy.archOverview.eyebrow}
              </span>
              <h2 className="chapter-title">{copy.archOverview.title}</h2>
              <p className="chapter-desc">{copy.archOverview.description}</p>
            </div>
          </div>
          <VectorCanvas
            svgMarkup={engineArchSvg}
            href="/diagrams/engine-architecture.svg"
            title={copy.archOverview.diagramAlt}
            badge={copy.archOverview.canvasBadge}
            locale={locale}
            size="large"
          />
        </Reveal>
      </section>

      {/* =====================================================================
          03 · SINGLE-FRAME RENDER GRAPH (INTERACTIVE VECTOR CANVAS)
          ===================================================================== */}
      <section id="pipeline" className="chapter container">
        <Reveal>
          <div className="chapter-head">
            <div>
              <span className="eyebrow mono">
                <i aria-hidden="true" />
                {copy.pipeline.eyebrow}
              </span>
              <h2 className="chapter-title">{copy.pipeline.title}</h2>
              <p className="chapter-desc">{copy.pipeline.description}</p>
            </div>
            <div className="chapter-actions">
              <a className="text-link" href={architectureUrl} target="_blank" rel="noreferrer">
                {copy.pipeline.specLink}
                <ArrowUpRight size={15} />
              </a>
            </div>
          </div>
          <VectorCanvas
            svgMarkup={renderPipelineSvg}
            href="/diagrams/render-pipeline.svg"
            title={copy.pipeline.diagramAlt}
            badge={copy.pipeline.canvasBadge}
            locale={locale}
            size="large"
          />
        </Reveal>
      </section>

      {/* =====================================================================
          04 · FOUR CORE CAPABILITY DEEP DIVES (EDITORIAL + FULL-WIDTH CANVAS)
          ===================================================================== */}
      <section id="deep-dives" className="chapter container">
        <Reveal>
          <div className="chapter-head">
            <div>
              <span className="eyebrow mono">
                <i aria-hidden="true" />
                {copy.deepDives.eyebrow}
              </span>
              <h2 className="chapter-title">{copy.deepDives.title}</h2>
              <p className="chapter-desc">{copy.deepDives.description}</p>
            </div>
          </div>

          <div className="deep-dive-stack">
            {capabilityDeepDives.map((item, idx) => (
              <article key={item.id} className="deep-dive-card">
                <div className="deep-dive-header">
                  <div className="deep-dive-lead">
                    <span className="eyebrow mono">
                      <i aria-hidden="true" />
                      {item.index} / {t(item.eyebrow, locale)}
                    </span>
                    <h3>{t(item.title, locale)}</h3>
                    <p className="deep-dive-summary">{t(item.summary, locale)}</p>
                    <div className="deep-dive-metrics">
                      {item.metrics.map((m) => (
                        <div key={m.label}>
                          <span className="mono">{m.label}</span>
                          <strong>{t(m.value, locale)}</strong>
                        </div>
                      ))}
                    </div>
                  </div>

                  <ul className="deep-dive-points">
                    {item.points.map((pt) => (
                      <li key={pt.lead[0]}>
                        <strong>{t(pt.lead, locale)}</strong>
                        <span>{t(pt.body, locale)}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="deep-dive-canvas">
                  <VectorCanvas
                    svgMarkup={deepDiveSvgs[idx]}
                    href={item.diagram}
                    title={t(item.diagramAlt, locale)}
                    badge={t(item.diagramCaption, locale)}
                    locale={locale}
                    size="medium"
                  />
                </div>
              </article>
            ))}
          </div>
        </Reveal>
      </section>

      {/* =====================================================================
          05 · COMPLETE ENGINE CAPABILITY MATRIX
          ===================================================================== */}
      <section id="capabilities" className="chapter container">
        <Reveal>
          <div className="chapter-head">
            <div>
              <span className="eyebrow mono">
                <i aria-hidden="true" />
                {copy.capabilities.eyebrow}
              </span>
              <h2 className="chapter-title">{copy.capabilities.title}</h2>
              <p className="chapter-desc">{copy.capabilities.description}</p>
            </div>
          </div>

          <div className="spec-matrix">
            {specMatrix.map((col) => (
              <div key={col.tag} className="spec-col">
                <h3>
                  {t(col.title, locale)}
                  <span className="mono">{col.tag}</span>
                </h3>
                <ul>
                  {col.items.map((it) => (
                    <li key={it.bold[0]}>
                      <strong>{t(it.bold, locale)}</strong>
                      <span>{t(it.text, locale)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </Reveal>
      </section>

      {/* =====================================================================
          06 · FLAGSHIP REAL-TIME WORLDS
          ===================================================================== */}
      <section id="showcase" className="chapter container">
        <Reveal>
          <div className="chapter-head">
            <div>
              <span className="eyebrow mono">
                <i aria-hidden="true" />
                {copy.featured.eyebrow}
              </span>
              <h2 className="chapter-title">{copy.featured.title}</h2>
              <p className="chapter-desc">{copy.featured.description}</p>
            </div>
            <GalleryLink locale={locale}>{copy.featured.all}</GalleryLink>
          </div>
          <div className="worlds-grid">
            {featured.map((example) => (
              <ExampleCard key={example.id} example={example} locale={locale} featured />
            ))}
          </div>
        </Reveal>
      </section>

      {/* =====================================================================
          07 · CLEAN PUBLIC API & CLOSING CTA
          ===================================================================== */}
      <section id="quickstart" className="chapter container">
        <Reveal>
          <div className="code-section">
            <div className="code-intro">
              <span className="eyebrow mono">
                <i aria-hidden="true" />
                {copy.code.eyebrow}
              </span>
              <h2 className="chapter-title">{copy.code.title}</h2>
              <p className="chapter-desc">{copy.code.description}</p>
              <a className="text-link" href={publicApiUrl} target="_blank" rel="noreferrer">
                {copy.code.source}
                <ArrowUpRight size={15} />
              </a>
              <p className="code-note">{copy.code.note}</p>
            </div>
            <CodeSample locale={locale} html={code} />
          </div>
        </Reveal>
      </section>

      <section className="final-cta container">
        <span className="eyebrow mono">
          <i aria-hidden="true" />
          {copy.cta.eyebrow}
        </span>
        <h2>{copy.cta.title}</h2>
        <p>{copy.cta.text}</p>
        <div className="cta-buttons">
          <Button asChild>
            <Link href={`/${locale}/examples`}>
              {copy.cta.examples}
              <ArrowRight size={16} />
            </Link>
          </Button>
          <Button asChild variant="outline">
            <a href={githubUrl} target="_blank" rel="noreferrer">
              {copy.cta.github}
              <ArrowUpRight size={15} />
            </a>
          </Button>
          <Button asChild variant="outline">
            <a href={docsUrl} target="_blank" rel="noreferrer">
              {copy.cta.docs}
              <ArrowUpRight size={15} />
            </a>
          </Button>
        </div>
      </section>
    </main>
  );
}
