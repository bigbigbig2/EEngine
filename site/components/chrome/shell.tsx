"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { ArrowUpRight, Menu, X } from "lucide-react";
import { dictionary } from "@/lib/i18n/dictionaries";
import { switchLocale, type Locale } from "@/lib/i18n/config";
import { architectureUrl, docsUrl, githubUrl, publicApiUrl } from "@/lib/routes";
import { Button } from "@/components/ui/button";

export function SiteHeader({ locale }: { locale: Locale }) {
  const copy = dictionary(locale).nav;
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const alternate = locale === "en" ? "zh-CN" : "en";
  const href = switchLocale(pathname, alternate);
  const navigation = [
    { title: copy.features, href: `/${locale}#systems` },
    { title: copy.examples, href: `/${locale}/examples` },
    { title: copy.docs, href: docsUrl, external: true },
    { title: copy.architecture, href: `/${locale}#pipeline` }
  ];
  return (
    <>
      <a className="skip-link" href="#main">
        {copy.skip}
      </a>
      <header className="site-header">
        <div className="header-inner">
          <Link className="wordmark" href={`/${locale}`} aria-label="EEngine">
            <span className="engine-mark" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            EEngine<span className="wordmark-period">.</span>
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
              <a href={publicApiUrl} target="_blank" rel="noreferrer">
                {copy.start}
                <ArrowUpRight size={14} />
              </a>
            </Button>
            <Button
              variant="ghost"
              className="menu-toggle"
              aria-label={open ? copy.close : copy.menu}
              aria-expanded={open}
              aria-controls="mobile-navigation"
              onClick={() => setOpen(!open)}
            >
              {open ? <X size={20} /> : <Menu size={20} />}
            </Button>
          </div>
        </div>
        {open && (
          <nav id="mobile-navigation" className="mobile-nav" aria-label={copy.menu}>
            {navigation.map((item) => (
              <Link key={item.title} href={item.href} onClick={() => setOpen(false)}>
                {item.title}
                <ArrowUpRight size={16} />
              </Link>
            ))}
            <a href={githubUrl} target="_blank" rel="noreferrer">
              GitHub
              <ArrowUpRight size={16} />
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
    <footer className="site-footer container">
      <div className="footer-top">
        <Link className="wordmark" href={`/${locale}`}>
          EEngine.
        </Link>
        <p>{copy.tagline}</p>
        <span className="mono status-label">{copy.status}</span>
      </div>
      <div className="footer-bottom">
        <p>
          {copy.notice}
          <br />
          <span>{copy.media}</span>
        </p>
        <div>
          <a href={githubUrl}>
            {copy.source}
            <ArrowUpRight size={13} />
          </a>
          <a href={docsUrl}>
            {copy.docs}
            <ArrowUpRight size={13} />
          </a>
          <a href={architectureUrl}>
            FrameProgram
            <ArrowUpRight size={13} />
          </a>
        </div>
      </div>
    </footer>
  );
}
