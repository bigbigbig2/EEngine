import "../globals.css";
import { fontClasses } from "@/lib/fonts";
import { siteMetadata } from "@/lib/metadata";
import { defaultLocale } from "@/lib/i18n/config";
export const metadata = siteMetadata;
export default function EntryLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang={defaultLocale} className={fontClasses}>
      <body>{children}</body>
    </html>
  );
}
