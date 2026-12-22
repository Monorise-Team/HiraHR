/**
 * Pliki CSV dla polskiego Excela: UTF-8 ze znacznikiem BOM, średnik jako separator, daty `RRRR-MM-DD`,
 * wiersze zakończone CRLF (wzór z FynraFinance i TimoTime).
 *
 * Moduł nie importuje `server-only`, żeby testy jednostkowe działały bez środowiska Next.js.
 */

export const CSV_SEPARATOR = ";";
const BOM = "\uFEFF";
const NEEDS_QUOTES = /[";\r\n]|^\s|\s$/;
/** Znaki, od których Excel zaczyna formułę (ochrona przed wstrzyknięciem formuły z imienia albo nazwiska). */
const FORMULA_START = /^[=+\-@\t\r]/;

function quote(value: string): string {
  return NEEDS_QUOTES.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Tekst pochodzący od ludzi (imię, nazwisko): z ochroną przed formułą i cudzysłowami w razie potrzeby. */
export function csvText(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return quote(safe);
}

/** Wartość wygenerowana przez HiraHR (data, liczba minut): tylko cudzysłowy w razie potrzeby. */
export function csvValue(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  return quote(String(value));
}

/** Cały plik CSV: nagłówek i wiersze (pola już przygotowane przez `csvText` i `csvValue`). */
export function csvDocument(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [header.map((name) => quote(name)).join(CSV_SEPARATOR)];
  for (const row of rows) lines.push(row.join(CSV_SEPARATOR));
  return `${BOM}${lines.join("\r\n")}\r\n`;
}
