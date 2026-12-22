import { MONORISE_APP_URLS, monoriseAppSwitchUrl, type MonoriseAppEnvironment } from "@monorise-team/config/apps";
import type { AppSwitcherApp } from "@monorise-team/ui";

/**
 * Środowisko adresów aplikacji według originu przeglądarki. Stałych adresów podglądu jeszcze nie ma (ADR-0097),
 * więc poza lokalnym i produkcyjnym oraz dla nieprawidłowego originu zwraca `null`.
 */
export function appEnvironment(origin: string): MonoriseAppEnvironment | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.hostname === "127.0.0.1") {
    return "local";
  }
  return url.origin === MONORISE_APP_URLS.production.hirahr ? "production" : null;
}

/**
 * Adres przejścia do innej aplikacji Monorise przez `/api/auth/sign-in` z `login_hint` (ADR-0118, ADR-0116).
 * W nieznanym środowisku (np. podgląd) zwraca `undefined`, dzięki czemu przełącznik się ukrywa.
 */
export function appSwitchHref(app: AppSwitcherApp, email: string, origin: string): string | undefined {
  const environment = appEnvironment(origin);
  if (!environment) return undefined;
  return monoriseAppSwitchUrl(app, { environment, loginHint: email });
}
