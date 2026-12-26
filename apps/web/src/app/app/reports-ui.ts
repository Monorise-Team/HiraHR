import { todayInPoland } from "./leave-ui";

/** Bieżący rok kalendarzowy według czasu w Polsce. */
export function currentYearInPoland(now: Date = new Date()): number {
  return Number(todayInPoland(now).slice(0, 4));
}

const turnoverFormat = new Intl.NumberFormat("pl-PL", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

const averageFormat = new Intl.NumberFormat("pl-PL", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});

/** Procent rotacji z przecinkiem (np. „12,5%”) albo „Brak danych”, gdy średni stan zatrudnienia to 0. */
export function formatTurnoverPercent(value: number | null): string {
  if (value === null) return "Brak danych";
  return `${turnoverFormat.format(value)}%`;
}

/** Średni stan zatrudnienia po polsku (np. „12” albo „12,5”). */
export function formatAverageHeadcount(value: number): string {
  return averageFormat.format(value);
}

/** Nazwa miesiąca po polsku dla klucza `RRRR-MM`, np. „styczeń”. */
export function formatMonthName(month: string): string {
  return new Intl.DateTimeFormat("pl-PL", { month: "long", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`));
}

/** Procentowa szerokość słupka względem największej wartości w serii (0 do 100). */
export function shareWidth(value: number, max: number): number {
  if (max <= 0 || value <= 0) return 0;
  return Math.min(100, (value / max) * 100);
}

/** Etykieta jednostki w raporcie: `null` to brak jednostki, nieznane ID to „Jednostka spoza listy”. */
export function reportUnitName(unitId: string | null, unitNames: ReadonlyMap<string, string>): string {
  if (unitId === null) return "Bez jednostki";
  return unitNames.get(unitId) ?? "Jednostka spoza listy";
}

/** Komunikat o aktywnych osobach bez żadnej umowy w HiraHR z poprawną polską odmianą. */
export function formatWithoutContractBanner(count: number): string {
  if (count === 1) return "1 osoba nie ma umowy w HiraHR, więc nie ma jej w raporcie.";
  const lastDigit = count % 10;
  const lastTwo = count % 100;
  const few = lastDigit >= 2 && lastDigit <= 4 && (lastTwo < 12 || lastTwo > 14);
  if (few) return `${count} osoby nie mają umowy w HiraHR, więc nie ma ich w raporcie.`;
  return `${count} osób nie ma umowy w HiraHR, więc nie ma ich w raporcie.`;
}
