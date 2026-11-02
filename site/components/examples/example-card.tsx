import Link from "next/link";
import { ArrowUpRight, Code2 } from "lucide-react";
import type { ExampleCardModel } from "@/lib/examples/registry";
import { dictionary } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/config";

export function ExampleMedia({
  example,
  locale,
  priority = false
}: {
  example: ExampleCardModel;
  locale: Locale;
  priority?: boolean;
}) {
  const copy = dictionary(locale).featured;
  return (
    <div className={`example-media ${example.poster ? "" : "media-pending"}`}>
      {example.poster ? (
        <img
          src={example.poster}
          alt={example.title + " — " + copy.historical}
          width={1440}
          height={810}
          loading={priority ? "eager" : "lazy"}
          fetchPriority={priority ? "high" : "auto"}
        />
      ) : (
        <div className="pending-plate">
          <div className="pending-crosshair" aria-hidden="true" />
          <span className="mono">{copy.noCapture}</span>
          <p>{copy.noCaptureText}</p>
        </div>
      )}
      <span className="media-label mono">
        {example.poster ? copy.capture : "EENGINE / " + example.id.toUpperCase()}
      </span>
      <span className="media-corner" aria-hidden="true">
        <ArrowUpRight size={20} strokeWidth={1.2} />
      </span>
    </div>
  );
}

export function ExampleCard({
  example,
  locale,
  featured = false
}: {
  example: ExampleCardModel;
  locale: Locale;
  featured?: boolean;
}) {
  const copy = dictionary(locale);
  return (
    <article className={`example-card ${featured ? "featured-card" : ""}`}>
      <a
        className="example-poster-link"
        href={example.runtimeUrl}
        target="_blank"
        rel="noreferrer"
        aria-label={`${copy.gallery.open}: ${example.title} (${copy.gallery.newTab})`}
      >
        <ExampleMedia example={example} locale={locale} />
      </a>
      <div className="example-card-content">
        <div className="example-card-kicker mono">
          <span>{copy.featured[example.kind]}</span>
          {example.experimental && <span className="experimental-label">{copy.gallery.experimental}</span>}
          {example.userModel && <span>{copy.gallery.input}</span>}
        </div>
        <h3>
          <a href={example.runtimeUrl} target="_blank" rel="noreferrer">
            {example.title}
            <ArrowUpRight size={18} />
          </a>
        </h3>
        <p>{example.description}</p>
        <div className="example-card-bottom">
          <div className="tags">
            {example.tags.slice(0, 3).map((tag) => (
              <span key={tag}>{tag}</span>
            ))}
          </div>
          <a
            href={example.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="source-action"
            aria-label={`${copy.gallery.viewSource}: ${example.title}`}
          >
            <Code2 size={15} />
          </a>
        </div>
      </div>
    </article>
  );
}

export function GalleryLink({ locale, children }: { locale: Locale; children: React.ReactNode }) {
  return (
    <Link href={`/${locale}/examples`} className="text-link">
      {children}
      <ArrowUpRight size={17} />
    </Link>
  );
}
