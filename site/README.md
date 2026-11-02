# EEngine Website / Visual Review Slice

Independent Next.js App Router application. The engine, examples and validation
remain separate owners. This site never imports the renderer or copies `.local`
model products. Default locale: Simplified Chinese; English remains switchable.

## Run

```powershell
npm ci --prefix site
npm run dev --prefix site
# http://localhost:3000/ -> /zh-CN
# http://localhost:3000/zh-CN
# http://localhost:3000/en/examples
```

The existing example server remains on port 5173:

```powershell
npm run dev --prefix examples
```

Gallery launch links open the independent Vite runtime in a new tab. Override
`NEXT_PUBLIC_EXAMPLES_ORIGIN` with an explicit HTTP(S) runtime origin if needed.
No gallery iframe, model load, GPU device or render loop is started implicitly.

## Check

```powershell
npm run content:check --prefix site
npm run typecheck --prefix site
npm test --prefix site
npm run build --prefix site
npm start --prefix site
# In another terminal, with Chrome installed:
npm run test:browser --prefix site
```

`scripts/collect-examples.mjs` reads canonical technical metadata from existing
`examples/{modules,integrated}/**/example.json`. `lib/examples/generated.json`
is regenerated before dev/typecheck/build. Presentation, translations and media
provenance are site-owned. Invalid IDs, missing translations and missing featured
posters fail the build. Adding an example requires localized public copy; no
website fields are written back into runtime metadata.

Browser smoke uses the repository's Playwright/CDP launcher with a separate
profile. It checks 1920/1440px desktop, 900px tablet and 390/320px mobile; English/Chinese,
search/filter, locale routing, mobile menu, pipeline focus, reduced motion,
no-JS navigation, zero GPU requests, zero model/pack fetches and an axe WCAG AA
smoke. Reports and screenshots stay in ignored `.local/site-review/`.
`CHROME_PATH` and `SITE_TEST_ORIGIN` override the local test host. An automatic
accessibility smoke is not a complete manual accessibility audit.

## Scope And Remaining Work

This is the design specification's first visual-review slice: shell, local IBM Plex
Sans/Mono and unicode-subset Noto Sans SC variable fonts, bilingual home and gallery,
twelve system cards, shared four-lane pipeline
model, source links and Shiki public-API sample. The user's visual revision makes
Chinese the default, replaces the overlapping hero with a shared alignment grid,
uses a bounded type scale and styles scrollbars without replacing browser scroll
semantics. Needed shadcn Button primitives
are copied and customized; Motion respects reduced motion. Fumadocs dependencies
are pinned for the next docs slice; no alternate documentation engine is built.

Example details, curated Fumadocs/MDX/search, expanded architecture, capture/video
automation and deployment composition are intentionally not implemented yet.
Docs links point to the real repository rather than nonexistent site routes.
Existing `examples/index.html` remains a development entry until the site owns
the complete public surface. The SCGI transaction failure remains renderer work,
not a website task or a reason to change the runtime here.

## Media And Rights

Three AVIF posters are compressed from real historical local EEngine captures.
Their source hashes, provenance and rights notes are recorded in
`lib/examples/media.json`. They are historical imagery, not evidence that the
current runtime/quality/performance has passed. Featured Sponza and Reflection
Gallery have posters; other unavailable captures use an explicit no-capture
state, not AI-generated or third-party substitute rendering.

**Local visual review only. Public media redistribution is not authorized by this
implementation.** Review scene attribution, repository licensing and applicable
Spark kernel evaluation/distribution rights before publishing. No deployment or
automatic import of ignored artifacts occurs. Set `SITE_URL` only for an intended
public canonical origin; local previews default to `noindex`.
