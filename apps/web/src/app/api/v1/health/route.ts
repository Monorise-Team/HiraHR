import { route } from "@/server/api";
import { missingSettings } from "@/server/required-settings";

export const dynamic = "force-dynamic";

/**
 * Kontrola stanu dla load balancera i monitoringu. Brak wymaganego ustawienia daje błąd, więc wdrożenie z niepełnymi
 * ustawieniami nie przejmie ruchu; nazwy ustawień są tylko w logach. Bazy i Core nie sprawdza: ich przerwa nie może
 * wyłączyć wszystkich serwerów naraz.
 */
export const GET = route(async () => {
  const missing = missingSettings();
  if (missing.length > 0) throw new Error(`Brakuje ustawień serwera: ${missing.join(", ")}`);
  return { status: "ok", version: process.env.npm_package_version ?? null };
});
