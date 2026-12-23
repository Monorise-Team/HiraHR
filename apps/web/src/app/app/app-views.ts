import type { Capabilities } from "@hirahr/client";
import { TimesheetMonthKey } from "@hirahr/contracts";

export type AppView = "profile" | "people" | "person" | "leave" | "timesheets" | "settings";

/** Sekcje „Ustawień”: „Wygląd” ma każda osoba, „Stanowiska” tylko z uprawnieniem do ustawień firmy. */
export type SettingsSection = "appearance" | "positions";

export const VIEW_HASHES: Record<AppView, string> = {
  profile: "#moj-profil",
  people: "#ludzie",
  person: "#osoba",
  leave: "#urlopy",
  timesheets: "#czas-pracy",
  settings: "#ustawienia",
};

export const SETTINGS_HASHES: Record<SettingsSection, string> = {
  appearance: "#ustawienia/wyglad",
  positions: "#ustawienia/stanowiska",
};

/** Adresy sprzed wspólnej zakładki „Ustawienia”; działają dalej (zakładki w przeglądarce, stare linki). */
const LEGACY_SETTINGS_HASHES: Record<string, SettingsSection> = {
  "#wyglad": "appearance",
  "#stanowiska": "positions",
};

export interface AppRoute {
  readonly view: AppView;
  /** Pracownik Core dla widoku karty osoby (`#osoba/<id>`). */
  readonly employeeId: string | null;
  /** Miesiąc zestawienia czasu pracy (`#czas-pracy/2026-10`); `null` to ostatni zakończony miesiąc. */
  readonly month: string | null;
}

/** Sekcje „Ustawień”, które widzi osoba z tymi uprawnieniami, w kolejności na ekranie. */
export function visibleSettingsSections(capabilities: Pick<Capabilities, "manageSettings">): SettingsSection[] {
  return capabilities.manageSettings ? ["appearance", "positions"] : ["appearance"];
}

/** Sekcja „Ustawień” z adresu. Nieznana albo niedostępna dla tej osoby wraca do „Wyglądu”. */
export function parseSettingsSection(
  hash: string,
  capabilities: Pick<Capabilities, "manageSettings">,
): SettingsSection {
  const normalized = hash.trim().toLowerCase();
  const section =
    LEGACY_SETTINGS_HASHES[normalized] ??
    (Object.keys(SETTINGS_HASHES) as SettingsSection[]).find((key) => SETTINGS_HASHES[key] === normalized);
  return section && visibleSettingsSections(capabilities).includes(section) ? section : "appearance";
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Adres karty osoby w aplikacji. */
export function personHash(employeeId: string): string {
  return `${VIEW_HASHES.person}/${employeeId}`;
}

/** Adres zestawienia czasu pracy za wybrany miesiąc. */
export function timesheetsHash(month: string): string {
  return `${VIEW_HASHES.timesheets}/${month}`;
}

/**
 * Rozpoznaje widok i parametr z fragmentu adresu: `#osoba/<uuid>` to karta osoby, `#czas-pracy/<miesiąc>`
 * zestawienie miesiąca, a nieznany albo pusty fragment wraca do „Mój profil”.
 */
export function parseRouteFromHash(hash: string): AppRoute {
  const normalized = hash.trim().toLowerCase();
  const personPrefix = `${VIEW_HASHES.person}/`;
  if (normalized.startsWith(personPrefix)) {
    const employeeId = normalized.slice(personPrefix.length);
    return UUID_PATTERN.test(employeeId)
      ? { view: "person", employeeId, month: null }
      : { view: "people", employeeId: null, month: null };
  }
  const view = parseViewFromHash(hash);
  const month = view === "timesheets" ? normalized.slice(`${VIEW_HASHES.timesheets}/`.length) : "";
  return { view, employeeId: null, month: TimesheetMonthKey.safeParse(month).success ? month : null };
}

/** Widok w trybie wsparcia (ADR-0119): operator nie ma profilu, urlopów ani zestawień, więc zaczyna od „Ludzi”. */
export function supportView(view: AppView): AppView {
  return view === "person" || view === "settings" ? view : "people";
}

export const DEFAULT_NO_ACCESS_MESSAGE = "HiraHR nie jest włączony dla Twojego konta. Poproś Ownera firmy o dostęp.";

export const AUTH_ERROR_MESSAGES: Record<string, string> = {
  expired: "Sesja logowania wygasła. Spróbuj zalogować się ponownie.",
  denied: "Logowanie zostało przerwane.",
  unavailable: "Serwer logowania Monorise jest chwilowo niedostępny.",
  failed: "Nie udało się dokończyć logowania. Spróbuj ponownie.",
};

/**
 * Zwraca komunikat blokady, gdy konto nie ma dostępu do HiraHR. Samoobsługa (własna kartoteka, saldo
 * i wnioski) działa bez ról, więc do korzystania z aplikacji wystarcza dostęp do produktu (ADR-0104).
 * Zwraca `null`, gdy osoba może korzystać z aplikacji.
 */
export function resolveAccessDenialMessage(capabilities: Capabilities): string | null {
  if (!capabilities.hasProductAccess) {
    return DEFAULT_NO_ACCESS_MESSAGE;
  }
  return null;
}

/**
 * Zamienia fragment adresu (`#moj-profil`, `#ludzie`, `#urlopy`, `#czas-pracy/…`, `#ustawienia/…`) na aktywny widok aplikacji.
 * Nieznany albo pusty fragment wraca do widoku „Mój profil”.
 */
export function parseViewFromHash(hash: string): AppView {
  const normalized = hash.trim().toLowerCase();
  if (normalized === VIEW_HASHES.settings || normalized.startsWith(`${VIEW_HASHES.settings}/`)) return "settings";
  if (normalized in LEGACY_SETTINGS_HASHES) return "settings";
  if (normalized === VIEW_HASHES.people) return "people";
  if (normalized === VIEW_HASHES.leave) return "leave";
  if (normalized === VIEW_HASHES.timesheets || normalized.startsWith(`${VIEW_HASHES.timesheets}/`)) return "timesheets";
  return "profile";
}

/** Usuwa przedrostek `/app` (przepisanie na hoście aplikacji), zapytanie i fragment ze ścieżki. */
export function normalizeAppPathname(pathname: string): string {
  const clean = pathname.split("?")[0]?.split("#")[0] ?? "/";
  if (clean === "/app" || clean === "/app/") return "/";
  if (clean.startsWith("/app/")) return clean.slice(4);
  return clean || "/";
}

/** Bezpieczny adres powrotu po zalogowaniu: tylko ścieżka w tej aplikacji, nigdy `//host`. */
export function sanitizeReturnTo(pathname: string, search = ""): string {
  const normalized = normalizeAppPathname(pathname);
  if (!normalized.startsWith("/") || normalized.startsWith("//")) {
    return "/";
  }
  return search ? `${normalized}${search.startsWith("?") ? search : `?${search}`}` : normalized;
}

/** Adres wyboru innego konta Monorise z powrotem na bieżący widok wraz z fragmentem (bez `auth_error` w zapytaniu). */
export function switchAccountHref(pathname: string, search = "", hash = ""): string {
  const normalized = normalizeAppPathname(pathname);
  if (!normalized.startsWith("/") || normalized.startsWith("//")) {
    return `/api/auth/sign-in?prompt=select_account&returnTo=${encodeURIComponent("/")}`;
  }
  const params = new URLSearchParams(search);
  params.delete("auth_error");
  const cleanSearch = params.toString();
  const safeHash = hash.startsWith("#") ? hash : "";
  const returnTo = `${sanitizeReturnTo(normalized, cleanSearch)}${safeHash}`;
  return `/api/auth/sign-in?prompt=select_account&returnTo=${encodeURIComponent(returnTo)}`;
}
