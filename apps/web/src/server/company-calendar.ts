import "server-only";
import type { CoreClient } from "@monorise-team/sdk";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { getMachineCoreClient } from "./core";
import { ApiFailure } from "./api";

type LocalDateString = string;

/**
 * Domyślny czas ważności pamięci podręcznej kalendarza dni wolnych firmy (1 godzina).
 * Zmiana kalendarza w Core emituje zdarzenie `organization.calendar.updated`, które
 * unieważnia wpis od razu przed upływem TTL (ADR-0107).
 */
export const DEFAULT_COMPANY_CALENDAR_CACHE_TTL_MS = 60 * 60_000;

export type CompanyCalendarCoreClient = Pick<CoreClient, "getProductDirectoryCalendar">;

export interface CompanyCalendarCacheFilter {
  readonly organizationId?: string;
  readonly year?: number;
}

export interface GetCompanyDayOffDatesParams {
  readonly organizationId: string;
  readonly year: number;
  readonly core?: CompanyCalendarCoreClient;
  readonly nowMs?: number;
}

export interface GetCompanyDayOffDatesForYearsParams {
  readonly organizationId: string;
  readonly years: Iterable<number>;
  readonly core?: CompanyCalendarCoreClient;
  readonly nowMs?: number;
}

export interface CompanyCalendarCache {
  getDayOffDates(params: GetCompanyDayOffDatesParams): Promise<ReadonlySet<LocalDateString>>;
  getDayOffDatesForYears(params: GetCompanyDayOffDatesForYearsParams): Promise<ReadonlySet<LocalDateString>>;
  invalidate(filter?: CompanyCalendarCacheFilter): void;
}

export interface CreateCompanyCalendarCacheOptions {
  readonly ttlMs?: number;
  readonly core?: CompanyCalendarCoreClient;
  readonly nowMs?: () => number;
}

interface CachedCalendarEntry {
  readonly fetchedAtMs: number;
  readonly daysOff: ReadonlySet<LocalDateString>;
}

function cacheKey(organizationId: string, year: number): string {
  return `${organizationId}:${year}`;
}

/**
 * Tworzy pamięć podręczną kalendarza dni wolnych firmy z MonoriseCore (`GET /core/v1/products/timotime/directory/calendar`,
 * zakres `core:directory.read`, ADR-0107).
 *
 * Przechowuje zbiór dat `YYYY-MM-DD` o rodzaju `STATUTORY` lub `COMPANY_DAY_OFF` dla pary `(organizationId, year)`
 * przez `ttlMs` oraz umożliwia natychmiastowe unieważnienie po zdarzeniu `organization.calendar.updated`.
 * Błędy odczytu z Core nie są buforowane.
 */
export function createCompanyCalendarCache(options: CreateCompanyCalendarCacheOptions = {}): CompanyCalendarCache {
  const ttlMs = options.ttlMs ?? DEFAULT_COMPANY_CALENDAR_CACHE_TTL_MS;
  const getNowMs = options.nowMs ?? (() => Date.now());
  const entries = new Map<string, CachedCalendarEntry>();
  let generation = 0;

  async function getDayOffDates(params: GetCompanyDayOffDatesParams): Promise<ReadonlySet<LocalDateString>> {
    const key = cacheKey(params.organizationId, params.year);
    const nowMs = params.nowMs ?? getNowMs();
    const cached = entries.get(key);
    if (cached && nowMs >= cached.fetchedAtMs && nowMs - cached.fetchedAtMs < ttlMs) {
      return cached.daysOff;
    }

    const requestGeneration = generation;
    const core = params.core ?? options.core ?? getMachineCoreClient();
    const calendar = await core.getProductDirectoryCalendar({
      path: { productKey: HIRAHR_PERMISSIONS.product },
      query: { organizationId: params.organizationId, year: params.year },
    });

    const daysOff = new Set<LocalDateString>();
    for (const day of calendar.days) {
      if (day.kind === "STATUTORY" || day.kind === "COMPANY_DAY_OFF") {
        daysOff.add(day.date);
      }
    }

    // Jeśli w trakcie żądania przyszło unieważnienie, nie zapisujemy potencjalnie nieaktualnej odpowiedzi.
    if (generation === requestGeneration) {
      entries.set(key, { fetchedAtMs: nowMs, daysOff });
    }
    return daysOff;
  }

  async function getDayOffDatesForYears(
    params: GetCompanyDayOffDatesForYearsParams,
  ): Promise<ReadonlySet<LocalDateString>> {
    const uniqueYears = [...new Set(params.years)];
    if (uniqueYears.length === 0) {
      return new Set();
    }
    if (uniqueYears.length === 1) {
      return getDayOffDates({
        organizationId: params.organizationId,
        year: uniqueYears[0]!,
        ...(params.core !== undefined ? { core: params.core } : {}),
        ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
      });
    }

    const perYear = await Promise.all(
      uniqueYears.map((year) =>
        getDayOffDates({
          organizationId: params.organizationId,
          year,
          ...(params.core !== undefined ? { core: params.core } : {}),
          ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
        }),
      ),
    );

    const merged = new Set<LocalDateString>();
    for (const yearSet of perYear) {
      for (const dateKey of yearSet) {
        merged.add(dateKey);
      }
    }
    return merged;
  }

  function invalidate(filter?: CompanyCalendarCacheFilter): void {
    generation += 1;
    if (!filter || (filter.organizationId === undefined && filter.year === undefined)) {
      entries.clear();
      return;
    }
    if (filter.organizationId !== undefined && filter.year !== undefined) {
      entries.delete(cacheKey(filter.organizationId, filter.year));
      return;
    }
    if (filter.organizationId !== undefined) {
      const prefix = `${filter.organizationId}:`;
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) {
          entries.delete(key);
        }
      }
      return;
    }
    const suffix = `:${filter.year}`;
    for (const key of entries.keys()) {
      if (key.endsWith(suffix)) {
        entries.delete(key);
      }
    }
  }

  return { getDayOffDates, getDayOffDatesForYears, invalidate };
}

/**
 * Jedna pamięć na proces. Next.js wczytuje `instrumentation.ts` (kanał zdarzeń)
 * oraz trasy API jako osobne kopie modułów, więc współdzielona instancja w `globalThis` gwarantuje,
 * że `organization.calendar.updated` unieważnia tę samą pamięć, z której korzysta liczenie urlopów.
 */
const processGlobal = globalThis as typeof globalThis & { __hirahrCompanyCalendarCache?: CompanyCalendarCache };
const companyCalendarCache = (processGlobal.__hirahrCompanyCalendarCache ??= createCompanyCalendarCache());

/** Zwraca współdzieloną w procesie pamięć podręczną kalendarza dni wolnych firmy. */
export function getCompanyCalendarCache(): CompanyCalendarCache {
  return companyCalendarCache;
}

/** Pobiera zbiór dni wolnych firmy (`STATUTORY` i `COMPANY_DAY_OFF`) dla firmy i roku. */
export function getCompanyDayOffDates(params: GetCompanyDayOffDatesParams): Promise<ReadonlySet<LocalDateString>> {
  return companyCalendarCache.getDayOffDates(params);
}

/** Pobiera połączony zbiór dni wolnych firmy (`STATUTORY` i `COMPANY_DAY_OFF`) dla wskazanych lat. */
export function getCompanyDayOffDatesForYears(
  params: GetCompanyDayOffDatesForYearsParams,
): Promise<ReadonlySet<LocalDateString>> {
  return companyCalendarCache.getDayOffDatesForYears(params);
}

/** Czyści pamięć podręczną kalendarza dni wolnych (całą, dla firmy albo dla pary firma+rok). */
export function invalidateCompanyCalendarCache(filter?: CompanyCalendarCacheFilter): void {
  companyCalendarCache.invalidate(filter);
}

/** Lata kalendarzowe, których dotyczy okres `from`–`to` (daty RRRR-MM-DD, włącznie). */
export function yearsInRange(from: string, to: string): number[] {
  const first = Number(from.slice(0, 4));
  const last = Number(to.slice(0, 4));
  const years: number[] = [];
  for (let year = first; year <= last; year++) years.push(year);
  return years;
}

/**
 * Dni wolne firmy na okres liczenia urlopu (ADR-0107). Gdy kalendarza nie da się pobrać z Core, odpowiada `503`:
 * zgadywanie zmieniłoby saldo urlopu pracownika.
 */
export async function requireCompanyDaysOff(
  organizationId: string,
  from: string,
  to: string,
): Promise<ReadonlySet<LocalDateString>> {
  try {
    return await getCompanyDayOffDatesForYears({ organizationId, years: yearsInRange(from, to) });
  } catch {
    throw new ApiFailure(
      503,
      "INTERNAL_ERROR",
      "Nie udało się pobrać kalendarza dni wolnych firmy. Spróbuj ponownie za chwilę.",
    );
  }
}
