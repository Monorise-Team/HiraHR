/**
 * Jedna aplikacja Next.js obsługuje dwa adresy (ADR-0096):
 *
 *   hira.monorise.studio       strona produktu i API /api/v1
 *   hirahr.monorise.studio  aplikacja w przeglądarce (ścieżki aplikacji pod /app)
 *
 * Lokalnie: hira.localhost:3600 i hirahr.localhost:3600 (przeglądarki kierują *.localhost na 127.0.0.1).
 */
export const DEFAULT_APP_HOSTS = ["hirahr.monorise.studio", "hirahr.localhost"];

/**
 * Nazwy, pod którymi działa aplikacja: domyślne i ta z `HIRAHR_APP_URL`.
 * `HIRAHR_APP_HOSTS` zastępuje całą listę.
 */
export function appHosts(
  env: string | undefined = process.env.HIRAHR_APP_HOSTS,
  appUrl: string | undefined = process.env.HIRAHR_APP_URL,
): string[] {
  if (env) {
    return env
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
  }
  return appUrl && URL.canParse(appUrl) ? [...DEFAULT_APP_HOSTS, new URL(appUrl).hostname] : DEFAULT_APP_HOSTS;
}

/** Nazwa hosta bez portu, małymi literami. */
export function hostname(header: string | null): string {
  const host = (header ?? "").trim().toLowerCase();
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1);
  return host.split(":")[0] ?? "";
}

export type Route = { kind: "next" } | { kind: "rewrite"; pathname: string } | { kind: "not-found" };

/** Co zrobić z żądaniem strony (nie API): przepisać na /app, przepuścić albo odpowiedzieć 404. */
export function routeFor(host: string, pathname: string, hosts: string[] = appHosts()): Route {
  const isAppPath = pathname === "/app" || pathname.startsWith("/app/");
  if (hosts.includes(host)) {
    if (isAppPath) return { kind: "next" };
    return { kind: "rewrite", pathname: `/app${pathname === "/" ? "" : pathname}` };
  }
  // Aplikacja działa tylko pod swoim adresem
  if (isAppPath) return { kind: "not-found" };
  return { kind: "next" };
}
