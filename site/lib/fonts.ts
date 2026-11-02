import localFont from "next/font/local";
const sans = localFont({
  src: "../node_modules/@fontsource-variable/ibm-plex-sans/files/ibm-plex-sans-latin-wght-normal.woff2",
  weight: "100 700",
  variable: "--font-sans",
  display: "swap",
  // Automatic Arial metric fallback can claim Chinese glyphs before Noto SC.
  adjustFontFallback: false
});
const mono = localFont({
  src: "../node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2",
  weight: "400",
  variable: "--font-mono",
  display: "swap"
});

export const fontClasses = `${sans.variable} ${mono.variable}`;
