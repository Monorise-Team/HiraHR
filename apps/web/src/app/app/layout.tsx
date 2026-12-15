import { createAppearanceInitScript, ProductFavicon, productThemes } from "@monorise-team/ui";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "../globals.css";

export const metadata: Metadata = {
  title: "HiraHR",
  description: "Kadry HiraHR w przeglądarce.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { colorScheme: "dark light" };

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pl" className="dark" data-theme={productThemes.hirahr} suppressHydrationWarning>
      <head>
        <ProductFavicon product="hirahr" />
        {/* Zapisany tryb i motyw przed pierwszym malowaniem, bez mignięcia */}
        <script dangerouslySetInnerHTML={{ __html: createAppearanceInitScript({ theme: productThemes.hirahr }) }} />
      </head>
      <body className="min-h-dvh">{children}</body>
    </html>
  );
}
