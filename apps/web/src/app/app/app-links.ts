import { monoriseAppEnvironment, monoriseAppSwitchUrl } from "@monorise-team/config/apps";
import type { AppSwitcherApp } from "@monorise-team/ui";

/**
 * Adres przejścia do innej aplikacji Monorise przez `/api/auth/sign-in` z `login_hint` (ADR-0118, ADR-0116).
 * W nieznanym środowisku (np. podgląd) zwraca `undefined`, dzięki czemu przełącznik się ukrywa.
 */
export function appSwitchHref(app: AppSwitcherApp, email: string, origin: string): string | undefined {
  const environment = monoriseAppEnvironment(origin);
  if (!environment) return undefined;
  return monoriseAppSwitchUrl(app, { environment, loginHint: email });
}
