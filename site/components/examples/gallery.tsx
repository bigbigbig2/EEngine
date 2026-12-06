"use client";

import { useMemo, useState } from "react";
import { Search, X, ArrowUpRight } from "lucide-react";
import { categoryIds, type Category, type ExampleCardModel } from "@/lib/examples/registry";
import { dictionary } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/config";
import { ExampleCard } from "./example-card";
import { Button } from "@/components/ui/button";

export function ExampleGallery({
  examples,
  featuredIds,
  locale
}: {
  examples: ExampleCardModel[];
  featuredIds: string[];
  locale: Locale;
}) {
  const copy = dictionary(locale).gallery;
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category>("all");
  const visible = useMemo(() => {
    const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    return examples.filter(
      (example) =>
        (category === "all" || example.categories.includes(category)) &&
        words.every((word) =>
          `${example.title} ${example.description} ${example.id} ${example.tags.join(" ")}`
            .toLocaleLowerCase()
            .includes(word)
        )
    );
  }, [examples, query, category]);
  const filtered = query.trim() !== "" || category !== "all";
  return (
    <>
      <div className="gallery-controls">
        <label className="search-input">
          <Search size={18} aria-hidden="true" />
          <span className="sr-only">{copy.search}</span>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={copy.placeholder}
            type="search"
          />
          {query && (
            <button type="button" aria-label={copy.reset} onClick={() => setQuery("")}>
              <X size={16} />
            </button>
          )}
        </label>
        <div className="category-list" role="group" aria-label={copy.filters}>
          {categoryIds.map((id) => (
            <button key={id} type="button" aria-pressed={category === id} onClick={() => setCategory(id)}>
              {copy[id]}
            </button>
          ))}
        </div>
      </div>
      <div className="gallery-runtime-note">
        <span className="live-dot" aria-hidden="true" />
        <p>
          {copy.runtimeNote} <span>{copy.runtimeMissing}</span>
        </p>
        <code>
          localhost:5173
          <ArrowUpRight size={12} />
        </code>
      </div>
      {!filtered && (
        <section className="gallery-featured" aria-labelledby="featured-title">
          <div className="catalog-heading">
            <h2 id="featured-title">{copy.captures}</h2>
            <span className="mono">01 — {String(featuredIds.length).padStart(2, "0")}</span>
          </div>
          <div className="featured-grid">
            {examples
              .filter((example) => featuredIds.includes(example.id))
              .map((example) => (
                <ExampleCard key={example.id} example={example} locale={locale} featured />
              ))}
          </div>
        </section>
      )}
      <section className="gallery-catalog" aria-labelledby="catalog-title">
        <div className="catalog-heading">
          <h2 id="catalog-title">{copy.catalog}</h2>
          <span className="mono" aria-live="polite">
            {visible.length} {copy.count}
          </span>
        </div>
        {visible.length ? (
          <div className="gallery-grid">
            {visible.map((example) => (
              <ExampleCard key={example.id} example={example} locale={locale} />
            ))}
          </div>
        ) : (
          <div className="empty-state">
            <p>{copy.empty}</p>
            <Button
              variant="outline"
              onClick={() => {
                setQuery("");
                setCategory("all");
              }}
            >
              {copy.reset}
            </Button>
          </div>
        )}
      </section>
    </>
  );
}
