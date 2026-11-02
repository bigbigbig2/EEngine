import "../globals.css";
import { fontClasses } from "@/lib/fonts";
import { siteMetadata } from "@/lib/metadata";
export const metadata = siteMetadata;
import { notFound } from "next/navigation";
import { isLocale, locales } from "@/lib/i18n/config";
import { SiteHeader, SiteFooter } from "@/components/chrome/shell";

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}
export default async function LocaleLayout({
  children,
  params
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  return (
    <html lang={locale} className={fontClasses}>
      <body>
        <div lang={locale} className={`locale-root locale-${locale}`}>
          <SiteHeader locale={locale} />
          {children}
          <SiteFooter locale={locale} />
        </div>
      </body>
    </html>
  );
}
