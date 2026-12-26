import type { Capabilities } from "@hirahr/client";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_NO_ACCESS_MESSAGE,
  SETTINGS_HASHES,
  laborCostsHash,
  normalizeAppPathname,
  parseRouteFromHash,
  parseSettingsSection,
  parseViewFromHash,
  reportsHash,
  resolveAccessDenialMessage,
  sanitizeReturnTo,
  supportView,
  switchAccountHref,
  timesheetsHash,
  visibleSettingsSections,
} from "@/app/app/app-views";

const NO_PERMISSIONS: Capabilities = {
  hasProductAccess: false,
  readEmployees: false,
  updateEmployees: false,
  hireEmployees: false,
  readSensitive: false,
  updateSensitive: false,
  requestLeave: false,
  approveLeave: false,
  manageLeave: false,
  readDocuments: false,
  manageDocuments: false,
  manageSettings: false,
  exportTimesheets: false,
  manageLaborCosts: false,
};

describe("rozpoznawanie widoku z fragmentu adresu (hash)", () => {
  it("domyślnie i dla nieznanych fragmentów wybiera widok Mój profil", () => {
    expect(parseViewFromHash("")).toBe("profile");
    expect(parseViewFromHash("#moj-profil")).toBe("profile");
    expect(parseViewFromHash("#nieznany")).toBe("profile");
  });

  it("rozpoznaje widoki Ludzie, Urlopy i Ustawienia niezależnie od wielkości liter", () => {
    expect(parseViewFromHash("#ludzie")).toBe("people");
    expect(parseViewFromHash("#LUDZIE")).toBe("people");
    expect(parseViewFromHash("#urlopy")).toBe("leave");
    expect(parseViewFromHash("#ustawienia")).toBe("settings");
    expect(parseViewFromHash("#ustawienia/stanowiska")).toBe("settings");
    expect(parseViewFromHash(" #WYGLAD ")).toBe("settings");
    expect(parseViewFromHash("#stanowiska")).toBe("settings");
    expect(parseViewFromHash("#ustawieniax")).toBe("profile");
  });
});

describe("widoki w trybie wsparcia (ADR-0119)", () => {
  it("prowadzi widoki osobiste i zestawienie do Ludzi, a kartę osoby i Ustawienia zostawia", () => {
    const personal = ["profile", "leave", "reports", "timesheets", "labor-costs", "people"] as const;
    expect(personal.map(supportView)).toEqual(personal.map(() => "people"));
    expect(supportView("person")).toBe("person");
    expect(supportView("settings")).toBe("settings");
  });
});

describe("zestawienie czasu pracy i raporty", () => {
  it("adres niesie miesiąc albo rok, a błędny parametr otwiera wartość domyślną", () => {
    expect(parseRouteFromHash(timesheetsHash("2026-10"))).toEqual({
      view: "timesheets",
      employeeId: null,
      month: "2026-10",
      year: null,
    });
    expect(parseRouteFromHash("#czas-pracy")).toEqual({
      view: "timesheets",
      employeeId: null,
      month: null,
      year: null,
    });
    expect(parseRouteFromHash("#czas-pracy/2026-13")).toEqual({
      view: "timesheets",
      employeeId: null,
      month: null,
      year: null,
    });
    expect(parseRouteFromHash("#czas-pracyx").view).toBe("profile");
    expect(parseRouteFromHash(laborCostsHash("2026-10"))).toEqual({
      view: "labor-costs",
      employeeId: null,
      month: "2026-10",
      year: null,
    });
    expect(parseRouteFromHash("#koszty-pracy/2026-13").month).toBeNull();
    expect(parseRouteFromHash(reportsHash(2026))).toEqual({
      view: "reports",
      employeeId: null,
      month: null,
      year: 2026,
    });
    expect(parseRouteFromHash("#raporty")).toEqual({
      view: "reports",
      employeeId: null,
      month: null,
      year: null,
    });
    expect(parseRouteFromHash("#raporty/1999").year).toBeNull();
    expect(parseRouteFromHash("#raporty/abc").year).toBeNull();
    expect(parseRouteFromHash("#raportyx").view).toBe("profile");
  });
});

describe("sekcje Ustawień", () => {
  const manager = { manageSettings: true, manageLaborCosts: false };
  const employee = { manageSettings: false, manageLaborCosts: false };

  it("Stanowiska widzi tylko osoba z uprawnieniem do ustawień, a Wygląd każda", () => {
    expect(visibleSettingsSections(manager)).toEqual(["appearance", "positions"]);
    expect(visibleSettingsSections(employee)).toEqual(["appearance"]);
    expect(visibleSettingsSections({ manageSettings: true, manageLaborCosts: true })).toEqual([
      "appearance",
      "positions",
      "labor-costs",
    ]);
  });

  it("nowe i stare adresy otwierają właściwą sekcję", () => {
    expect(parseSettingsSection("#ustawienia", manager)).toBe("appearance");
    expect(parseSettingsSection(SETTINGS_HASHES.positions, manager)).toBe("positions");
    expect(parseSettingsSection("#stanowiska", manager)).toBe("positions");
    expect(parseSettingsSection("#wyglad", manager)).toBe("appearance");
  });

  it("nieznana albo niedostępna sekcja wraca do Wyglądu", () => {
    expect(parseSettingsSection("#ustawienia/nieznana", manager)).toBe("appearance");
    expect(parseSettingsSection("#ustawienia/stanowiska", employee)).toBe("appearance");
    expect(parseSettingsSection("#stanowiska", employee)).toBe("appearance");
    expect(parseSettingsSection("#ustawienia/koszty-pracy", manager)).toBe("appearance");
  });
});

describe("stan dostępu do aplikacji na podstawie capabilities", () => {
  it("blokuje dostęp, gdy konto nie ma włączonego produktu HiraHR", () => {
    expect(resolveAccessDenialMessage(NO_PERMISSIONS)).toBe(DEFAULT_NO_ACCESS_MESSAGE);
  });

  it("wpuszcza osobę z dostępem do produktu nawet bez ról, bo samoobsługa nie wymaga uprawnień (ADR-0104)", () => {
    expect(resolveAccessDenialMessage({ ...NO_PERMISSIONS, hasProductAccess: true })).toBeNull();
    expect(
      resolveAccessDenialMessage({
        ...NO_PERMISSIONS,
        hasProductAccess: true,
        readEmployees: true,
        approveLeave: true,
        requestLeave: true,
      }),
    ).toBeNull();
  });
});

describe("adres powrotu po zalogowaniu", () => {
  it("usuwa przedrostek /app i zostawia tylko ścieżkę w aplikacji", () => {
    expect(normalizeAppPathname("/app")).toBe("/");
    expect(normalizeAppPathname("/app/ludzie?x=1#y")).toBe("/ludzie");
    expect(sanitizeReturnTo("/app/ludzie", "x=1")).toBe("/ludzie?x=1");
  });

  it("nigdy nie pozwala wrócić na inny host", () => {
    expect(sanitizeReturnTo("//evil.example")).toBe("/");
    expect(sanitizeReturnTo("https://evil.example/")).toBe("/");
  });
});

describe("adres przełączania konta", () => {
  it("zachowuje bieżącą ścieżkę i zapytanie w returnTo", () => {
    expect(switchAccountHref("/app/urlopy", "?rok=2026")).toBe(
      "/api/auth/sign-in?prompt=select_account&returnTo=%2Furlopy%3Frok%3D2026",
    );
  });

  it("dla niebezpiecznej ścieżki //evil.test ustawia returnTo na / bez zapytania i fragmentu", () => {
    expect(switchAccountHref("//evil.test", "?x=1", "#leave")).toBe(
      "/api/auth/sign-in?prompt=select_account&returnTo=%2F",
    );
  });

  it("zachowuje fragment adresu zaczynający się od #", () => {
    expect(switchAccountHref("/", "", "#leave")).toBe("/api/auth/sign-in?prompt=select_account&returnTo=%2F%23leave");
    expect(switchAccountHref("/", "", "leave")).toBe("/api/auth/sign-in?prompt=select_account&returnTo=%2F");
  });

  it("zachowuje jednocześnie zapytanie i fragment adresu", () => {
    expect(switchAccountHref("/app", "?rok=2026", "#urlopy")).toBe(
      "/api/auth/sign-in?prompt=select_account&returnTo=%2F%3Frok%3D2026%23urlopy",
    );
  });

  it("usuwa parametr auth_error i zachowuje pozostałe parametry", () => {
    expect(switchAccountHref("/ludzie", "?auth_error=denied&q=anna")).toBe(
      "/api/auth/sign-in?prompt=select_account&returnTo=%2Fludzie%3Fq%3Danna",
    );
    expect(switchAccountHref("/ludzie", "?auth_error=expired")).toBe(
      "/api/auth/sign-in?prompt=select_account&returnTo=%2Fludzie",
    );
  });
});

describe("trasy kartoteki", () => {
  it("rozpoznaje kartę osoby i ustawienia, a błędny identyfikator wraca do listy ludzi", async () => {
    const { parseRouteFromHash, personHash } = await import("@/app/app/app-views");
    const id = "01a20ff0-0000-7000-8000-00000000e001";
    expect(personHash(id)).toBe(`#osoba/${id}`);
    expect(parseRouteFromHash(`#osoba/${id}`)).toEqual({ view: "person", employeeId: id, month: null, year: null });
    expect(parseRouteFromHash("#osoba/nie-uuid")).toEqual({
      view: "people",
      employeeId: null,
      month: null,
      year: null,
    });
    expect(parseRouteFromHash("#ustawienia/stanowiska")).toEqual({
      view: "settings",
      employeeId: null,
      month: null,
      year: null,
    });
    expect(parseRouteFromHash("")).toEqual({ view: "profile", employeeId: null, month: null, year: null });
  });

  it("formatuje umowy, wynagrodzenia, adresy i rachunki po polsku", async () => {
    const ui = await import("@/app/app/people-ui");
    expect(ui.formatDate("2026-03-01")).toBe("1 marca 2026");
    expect(ui.formatContractPeriod("2026-01-01", null)).toBe("od 1 stycznia 2026");
    expect(ui.formatFte("1/1")).toBe("pełny etat");
    expect(ui.formatFte("1/2")).toBe("1/2 etatu");
    // Po polsku tysiące rozdziela się dopiero od pięciu cyfr (9200,00, ale 15 000,00)
    expect(ui.formatSalary({ amount: "9200.00", currency: "PLN", period: "MONTH" }).replace(/\s/g, " ")).toBe(
      "9200,00 zł brutto miesięcznie",
    );
    expect(ui.formatSalary({ amount: "15000", currency: "PLN", period: "HOUR" }).replace(/\s/g, " ")).toBe(
      "15 000,00 zł brutto za godzinę",
    );
    expect(ui.formatAddress({ street: "Długa 5/2", postalCode: "30-001", city: "Kraków", country: "Polska" })).toBe(
      "Długa 5/2, 30-001 Kraków",
    );
    expect(ui.formatIban("PL61109010140000071219812874")).toBe("PL61 1090 1014 0000 0712 1981 2874");
    expect(ui.formatSensitiveFields(["pesel", "salary"])).toBe("PESEL, wynagrodzenie");
  });
});
