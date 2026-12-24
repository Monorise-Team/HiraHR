import { ProductFavicon, productThemes } from "@monorise-team/ui";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "../globals.css";

/** Adresy pochodzą z ustawień serwera, więc strona nie może powstać raz, w czasie budowania obrazu (ADR-0125). */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.HIRAHR_API_URL ?? "https://hira.monorise.studio"),
  title: "HiraHR: kadry w przeglądarce",
  description:
    "HiraHR to kadry Monorise w przeglądarce: kartoteka pracowników, urlopy i akta osobowe po polsku, ze strukturą firmy i logowaniem kontem Monorise.",
  alternates: { canonical: "/" },
};

export const viewport: Viewport = { themeColor: "#071826", colorScheme: "dark" };

export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pl" className="dark" data-theme={productThemes.hirahr}>
      <head>
        <ProductFavicon product="hirahr" />
      </head>
      <body className="min-h-dvh">{children}</body>
    </html>
  );
}
