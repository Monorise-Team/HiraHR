import { definePermissions, type PermissionKeyOf } from "@monorise-team/permissions";

/**
 * Uprawnienia HiraHR deklarowane w kodzie produktu (ADR-0036, ADR-0104, karta produktu HiraHR).
 * Manifest i gotowe role są rejestrowane w MonoriseCore poleceniem `pnpm permissions:register`.
 * Zakres (`ORGANIZATION` albo jednostki Core) ogranicza, czyje kartoteki, wnioski i dokumenty widać.
 * `sensitive.*` (ADR-0033, ADR-0104), `timesheets.export` (ADR-0122) i `labor_costs.manage` (ADR-0128) HiraHR uznaje
 * wyłącznie w zakresie całej firmy.
 *
 * `support: true` dostaje operator Monorise, gdy Owner zgodzi się na dostęp serwisowy (ADR-0119): tylko odczyt,
 * w zakresie całej firmy. Prywatnych danych osoby, urlopów i dokumentów operator nie widzi.
 */
export const HIRAHR_PERMISSIONS = definePermissions("hirahr", {
  "employees.read": {
    description: "Podgląd kartotek pracowników w dostępnych jednostkach, bez danych wrażliwych",
    support: true,
  },
  "employees.update": "Edycja kartotek, umów i stanowisk pracowników w dostępnych jednostkach",
  "sensitive.read": {
    description: "Podgląd danych wrażliwych (PESEL, rachunek, wynagrodzenie); tylko w zakresie całej firmy",
    mfa: true,
  },
  "sensitive.update": {
    description: "Edycja danych wrażliwych (PESEL, rachunek, wynagrodzenie); tylko w zakresie całej firmy",
    mfa: true,
  },
  "leave.request": "Składanie własnych wniosków urlopowych",
  "leave.approve": "Akceptacja wniosków urlopowych w dostępnych jednostkach",
  "leave.manage": "Rodzaje nieobecności, salda i korekty urlopów",
  "documents.read": "Podgląd akt osobowych w dostępnych jednostkach",
  "documents.manage": "Dodawanie i usuwanie dokumentów w aktach osobowych",
  "timesheets.export": {
    description: "Zestawienie czasu pracy firmy dla płac i pobranie go do CSV; tylko w zakresie całej firmy",
    mfa: true,
  },
  "labor_costs.manage": {
    description: "Liczenie kosztów pracy i przekazywanie sum do FynraFinance; tylko w zakresie całej firmy",
    mfa: true,
  },
  "settings.manage": {
    description: "Ustawienia HiraHR: stanowiska i polityki urlopowe",
    mfa: true,
  },
});

export const HIRAHR_PERMISSION_MANIFEST = HIRAHR_PERMISSIONS.manifest;

export type HirahrPermissionKey = PermissionKeyOf<typeof HIRAHR_PERMISSIONS>;

/** Uprawnienia, które HiraHR uznaje tylko przy zakresie całej firmy (`ORGANIZATION`). */
export const HIRAHR_ORGANIZATION_ONLY_PERMISSIONS: readonly HirahrPermissionKey[] = [
  HIRAHR_PERMISSIONS.keys["sensitive.read"],
  HIRAHR_PERMISSIONS.keys["sensitive.update"],
  HIRAHR_PERMISSIONS.keys["timesheets.export"],
  HIRAHR_PERMISSIONS.keys["labor_costs.manage"],
];

export interface HirahrRoleTemplate {
  readonly key: `hirahr.${string}`;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly [HirahrPermissionKey, ...HirahrPermissionKey[]];
}

/**
 * Gotowe role (szablony) HiraHR wysyłane do MonoriseCore zaraz po manifeście uprawnień (ADR-0033, ADR-0036).
 * Samoobsługa (własna kartoteka, saldo i wnioski) działa dla każdej osoby z dostępem do HiraHR bez ról.
 */
export const HIRAHR_ROLE_TEMPLATES = [
  {
    key: "hirahr.employee",
    name: "Pracownik",
    description: "Składa własne wnioski urlopowe i przegląda swoją kartotekę",
    permissions: [HIRAHR_PERMISSIONS.keys["leave.request"]],
  },
  {
    key: "hirahr.manager",
    name: "Kierownik",
    description: "Przegląda kartoteki i akceptuje wnioski urlopowe w swoich jednostkach",
    permissions: [
      HIRAHR_PERMISSIONS.keys["employees.read"],
      HIRAHR_PERMISSIONS.keys["leave.request"],
      HIRAHR_PERMISSIONS.keys["leave.approve"],
    ],
  },
  {
    key: "hirahr.hr",
    name: "Kadry",
    description:
      "Prowadzi kartoteki, urlopy, dokumenty i ustawienia; dane wrażliwe, zestawienie czasu pracy i koszty pracy " +
      "tylko przy przypisaniu w zakresie całej firmy",
    permissions: [
      HIRAHR_PERMISSIONS.keys["employees.read"],
      HIRAHR_PERMISSIONS.keys["employees.update"],
      HIRAHR_PERMISSIONS.keys["sensitive.read"],
      HIRAHR_PERMISSIONS.keys["sensitive.update"],
      HIRAHR_PERMISSIONS.keys["leave.request"],
      HIRAHR_PERMISSIONS.keys["leave.approve"],
      HIRAHR_PERMISSIONS.keys["leave.manage"],
      HIRAHR_PERMISSIONS.keys["documents.read"],
      HIRAHR_PERMISSIONS.keys["documents.manage"],
      HIRAHR_PERMISSIONS.keys["timesheets.export"],
      HIRAHR_PERMISSIONS.keys["labor_costs.manage"],
      HIRAHR_PERMISSIONS.keys["settings.manage"],
    ],
  },
] as const satisfies readonly HirahrRoleTemplate[];
