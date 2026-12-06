"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { ArrowUpRight, Menu, X } from "lucide-react";
import { dictionary } from "@/lib/i18n/dictionaries";
import { switchLocale, type Locale } from "@/lib/i18n/config";
import { architectureUrl, docsUrl, githubUrl } from "@/lib/routes";
import { Button } from "@/components/ui/button";

export function SiteHeader({ locale }: { locale: Locale }) {
  const copy = dictionary(locale).nav;
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const alternate = locale === "en" ? "zh-CN" : "en";
  const href = switchLocale(pathname, alternate);
  const navigation = [
    { title: copy.compare, href: `/${locale}#comparison` },
    { title: copy.architecture, href: `/${locale}#architecture` },
    { title: copy.pipeline, href: `/${locale}#pipeline` },
    { title: copy.features, href: `/${locale}#deep-dives` },
    { title: copy.examples, href: `/${locale}/examples` },
    { title: copy.docs, href: docsUrl, external: true }
  ];
  return (
    <>
      <a className="skip-link" href="#main">
        {copy.skip}
      </a>
      <header className="site-header">
        <div className="header-inner">
          <Link className="wordmark" href={`/${locale}`} aria-label="EEngine">
            <span className="brand-dot" aria-hidden="true" />
            <span>EEngine</span>
          </Link>
          <nav className="desktop-nav" aria-label={locale === "en" ? "Main navigation" : "主导航"}>
            {navigation.map((item) => (
              <Link
                key={item.title}
                className={pathname.includes("/examples") && item.href.endsWith("/examples") ? "active" : ""}
                href={item.href}
                {...(item.external ? { target: "_blank", rel: "noreferrer" } : {})}
              >
                {item.title}
              </Link>
            ))}
          </nav>
          <div className="header-actions">
            <Link
              className="language-control"
              href={href}
              lang={alternate}
              aria-label={copy.language}
              onClick={() => setOpen(false)}
            >
              <span aria-current={locale === "zh-CN" ? "true" : undefined}>中文</span>
              <span aria-hidden="true">/</span>
              <span aria-current={locale === "en" ? "true" : undefined}>EN</span>
            </Link>
            <a className="github-link" href={githubUrl} target="_blank" rel="noreferrer">
              GitHub <ArrowUpRight size={13} />
            </a>
            <Button asChild size="small" className="header-start">
              <Link href={`/${locale}#quickstart`}>
                {copy.start}
              </Link>
            </Button>
            <Button
              variant="ghost"
              className="menu-toggle"
              aria-label={open ? copy.close : copy.menu}
              aria-expanded={open}
              aria-controls="mobile-navigation"
              onClick={() => setOpen(!open)}
            >
              {open ? <X size={19} /> : <Menu size={19} />}
            </Button>
          </div>
        </div>
        {open && (
          <nav id="mobile-navigation" className="mobile-nav" aria-label={copy.menu}>
            {navigation.map((item) => (
              <Link
                key={item.title}
                href={item.href}
                onClick={() => setOpen(false)}
                {...(item.external ? { target: "_blank", rel: "noreferrer" } : {})}
              >
                {item.title}
                <ArrowUpRight size={15} />
              </Link>
            ))}
            <a href={githubUrl} target="_blank" rel="noreferrer">
              GitHub
              <ArrowUpRight size={15} />
            </a>
          </nav>
        )}
      </header>
    </>
  );
}

export function SiteFooter({ locale }: { locale: Locale }) {
  const copy = dictionary(locale).footer;
  return (
    <footer className="site-footer">
      <div className="container footer-inner">
        <div className="footer-top">
          <div className="footer-brand">
            <Link className="wordmark" href={`/${locale}`}>
              <span className="brand-dot" aria-hidden="true" />
              <span>EEngine</span>
            </Link>
            <p>{copy.tagline}</p>
          </div>
          <span className="mono status-label">{copy.status}</span>
        </div>
        <div className="footer-bottom">
          <p className="mono">{copy.copyright}</p>
          <div className="footer-links">
            <a href={githubUrl} target="_blank" rel="noreferrer">
              {copy.source}
              <ArrowUpRight size={13} />
            </a>
            <a href={docsUrl} target="_blank" rel="noreferrer">
              {copy.docs}
              <ArrowUpRight size={13} />
            </a>
            <a href={architectureUrl} target="_blank" rel="noreferrer">
              {copy.architecture}
              <ArrowUpRight size={13} />
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
