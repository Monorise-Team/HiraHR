import { randomUUID } from "node:crypto";

/**
 * Czyste reguły łączenia umów w zatrudnienia i uzgadniania ogłoszeń początku oraz końca zatrudnienia
 * dla integracji K-07 (ADR-0123). Brak I/O — moduł można testować bez bazy danych.
 */

/** Maksymalna przerwa (w dniach kalendarzowych) między umowami, które nadal tworzą jedno zatrudnienie. */
export const EMPLOYMENT_MAX_GAP_DAYS = 14;

/** Jak stare (w dniach) nieogłoszone jeszcze rozpoczęcie zatrudnienia ogłaszamy przy pierwszym zapisie. */
export const START_BACKFILL_DAYS = 14;

/** Z jakim wyprzedzeniem (w dniach) przed ostatnim dniem pracy ogłaszamy koniec zatrudnienia. */
export const END_LEAD_DAYS = 30;

/** Jak stare (w dniach) nieogłoszone jeszcze zakończenie zatrudnienia nadal ogłaszamy. */
export const END_BACKFILL_DAYS = 14;

export interface ContractWindow {
  readonly id: string;
  /** Data rozpoczęcia (`YYYY-MM-DD`, włącznie). */
  readonly startDate: string;
  /** Ostatni dzień umowy (`YYYY-MM-DD`, włącznie) albo `null` dla umowy bez daty końca. */
  readonly endDate: string | null;
}

export interface EmploymentPeriod {
  /** Najwcześniejszy dzień rozpoczęcia w tym ciągłym okresie zatrudnienia (`YYYY-MM-DD`). */
  readonly startDate: string;
  /** Najpóźniejszy ostatni dzień w tym okresie (`YYYY-MM-DD`) albo `null`, gdy dowolna umowa nie ma końca. */
  readonly lastDay: string | null;
  /** Identyfikatory umów wchodzących w skład zatrudnienia, posortowane po dacie rozpoczęcia i `id`. */
  readonly contractIds: readonly string[];
}

export interface EmploymentAnnouncementRow {
  readonly id: string;
  readonly contractId: string;
  readonly announcedStartDate: string | null;
  readonly announcedLastDay: string | null;
  readonly nextCheckOn: string | null;
  readonly createdAt: Date;
}

export type PlannedEmploymentEvent =
  | {
      readonly kind: "starting";
      readonly employmentId: string;
      readonly startDate: string;
      readonly cancelled: boolean;
    }
  | {
      readonly kind: "ending";
      readonly employmentId: string;
      readonly lastDay: string;
      readonly cancelled: boolean;
    };

export interface EmploymentAnnouncementMutation {
  readonly id: string;
  readonly contractId: string;
  readonly announcedStartDate: string | null;
  readonly announcedLastDay: string | null;
  readonly nextCheckOn: string | null;
}

export interface EmploymentAnnouncementPlan {
  readonly events: readonly PlannedEmploymentEvent[];
  readonly inserts: readonly EmploymentAnnouncementMutation[];
  readonly updates: readonly EmploymentAnnouncementMutation[];
  readonly deletes: readonly string[];
}

export interface PlanEmploymentAnnouncementsInput {
  readonly contracts: readonly ContractWindow[];
  readonly announcements: readonly EmploymentAnnouncementRow[];
  /** Dzisiejsza data kalendarzowa (`YYYY-MM-DD`). */
  readonly today: string;
  /** Generator identyfikatorów nowych wierszy (w produkcji `uuidv7`). */
  readonly generateId?: () => string;
}

/** Przesuwa datę kalendarzową (`YYYY-MM-DD`) o podaną liczbę dni w UTC. */
export function addCalendarDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/**
 * Efektywna data końca umowy po uwzględnieniu usunięcia danych osoby (ADR-0120). Umowy osoby
 * z usuniętymi danymi zostają w bazie bez zmian do końca terminu przechowywania, więc w wyliczeniach
 * kończą się najpóźniej w dniu usunięcia.
 */
export function effectiveContractEndDate(signedEnd: string | null, removedOn: string | undefined): string | null {
  if (!removedOn) return signedEnd;
  return signedEnd === null || removedOn < signedEnd ? removedOn : signedEnd;
}

/**
 * Grupuje umowy jednej osoby w ciągłe okresy zatrudnienia. Umowa dołącza do bieżącego okresu,
 * gdy zaczyna się najwyżej `EMPLOYMENT_MAX_GAP_DAYS` dni po jego ostatnim dniu (albo się na niego
 * nakłada, albo okres nie ma daty końca).
 */
export function groupContractsIntoEmployments(contracts: readonly ContractWindow[]): EmploymentPeriod[] {
  if (contracts.length === 0) return [];

  const sorted = [...contracts].sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id.localeCompare(b.id));
  const periods: { startDate: string; lastDay: string | null; contractIds: string[] }[] = [];

  for (const contract of sorted) {
    const running = periods[periods.length - 1];
    const joinsRunning =
      running !== undefined &&
      (running.lastDay === null || contract.startDate <= addCalendarDays(running.lastDay, EMPLOYMENT_MAX_GAP_DAYS));

    if (joinsRunning) {
      running.contractIds.push(contract.id);
      if (running.lastDay === null || contract.endDate === null) {
        running.lastDay = null;
      } else if (contract.endDate > running.lastDay) {
        running.lastDay = contract.endDate;
      }
    } else {
      periods.push({
        startDate: contract.startDate,
        lastDay: contract.endDate,
        contractIds: [contract.id],
      });
    }
  }

  return periods;
}

/**
 * Wyznacza zdarzenia `starting` / `ending` oraz zmiany wierszy `employment_announcements`
 * potrzebne do uzgodnienia zapisanych ogłoszeń z aktualną listą umów osoby.
 */
export function planEmploymentAnnouncements(input: PlanEmploymentAnnouncementsInput): EmploymentAnnouncementPlan {
  const generateId = input.generateId ?? (() => randomUUID());
  const periods = groupContractsIntoEmployments(input.contracts);

  const contractToPeriod = new Map<string, number>();
  for (let i = 0; i < periods.length; i += 1) {
    for (const contractId of periods[i]!.contractIds) {
      contractToPeriod.set(contractId, i);
    }
  }

  // Najstarszy wiersz wygrywa przy łączeniu dwóch zatrudnień w jedno (createdAt, potem id).
  const sortedRows = [...input.announcements].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );

  const periodOwner = new Map<number, { row: EmploymentAnnouncementRow; repaired: boolean }>();
  const surplusRows: EmploymentAnnouncementRow[] = [];
  const orphanRows: EmploymentAnnouncementRow[] = [];

  for (const row of sortedRows) {
    const periodIndex = contractToPeriod.get(row.contractId);
    if (periodIndex !== undefined) {
      if (!periodOwner.has(periodIndex)) {
        periodOwner.set(periodIndex, { row, repaired: false });
      } else {
        surplusRows.push(row);
      }
    } else {
      orphanRows.push(row);
    }
  }

  // Naprawa: gdy umowa wskazywana przez wiersz zniknęła, ale dokładnie jedno nieprzypisane
  // zatrudnienie ma tę samą ogłoszoną datę startu albo końca, przenosimy wiersz zamiast wycofywać.
  const withdrawnRows: EmploymentAnnouncementRow[] = [];
  for (const row of orphanRows) {
    const matches: number[] = [];
    for (let i = 0; i < periods.length; i += 1) {
      if (periodOwner.has(i)) continue;
      const period = periods[i]!;
      const startMatches = row.announcedStartDate !== null && period.startDate === row.announcedStartDate;
      const endMatches = row.announcedLastDay !== null && period.lastDay === row.announcedLastDay;
      if (startMatches || endMatches) {
        matches.push(i);
      }
    }
    if (matches.length === 1) {
      periodOwner.set(matches[0]!, { row, repaired: true });
    } else {
      withdrawnRows.push(row);
    }
  }

  const events: PlannedEmploymentEvent[] = [];
  const inserts: EmploymentAnnouncementMutation[] = [];
  const updates: EmploymentAnnouncementMutation[] = [];
  const deletes: string[] = [];

  for (const row of [...surplusRows, ...withdrawnRows]) {
    if (row.announcedStartDate !== null) {
      events.push({
        kind: "starting",
        employmentId: row.id,
        startDate: row.announcedStartDate,
        cancelled: true,
      });
    }
    if (row.announcedLastDay !== null) {
      events.push({
        kind: "ending",
        employmentId: row.id,
        lastDay: row.announcedLastDay,
        cancelled: true,
      });
    }
    deletes.push(row.id);
  }

  const startBackfillCutoff = addCalendarDays(input.today, -START_BACKFILL_DAYS);
  const endLeadCutoff = addCalendarDays(input.today, END_LEAD_DAYS);
  const endBackfillCutoff = addCalendarDays(input.today, -END_BACKFILL_DAYS);

  for (let i = 0; i < periods.length; i += 1) {
    const period = periods[i]!;
    const owned = periodOwner.get(i);
    const row = owned?.row;
    const employmentId = row ? row.id : generateId();
    const nextContractId = row ? (owned.repaired ? period.contractIds[0]! : row.contractId) : period.contractIds[0]!;

    // 1. Początek zatrudnienia (zawsze przed końcem w obrębie jednego zatrudnienia)
    let nextAnnouncedStart = row?.announcedStartDate ?? null;
    if (nextAnnouncedStart !== null) {
      if (nextAnnouncedStart !== period.startDate) {
        events.push({
          kind: "starting",
          employmentId,
          startDate: period.startDate,
          cancelled: false,
        });
        nextAnnouncedStart = period.startDate;
      }
    } else if (period.startDate >= startBackfillCutoff) {
      events.push({
        kind: "starting",
        employmentId,
        startDate: period.startDate,
        cancelled: false,
      });
      nextAnnouncedStart = period.startDate;
    }

    // 2. Koniec zatrudnienia
    let nextAnnouncedEnd = row?.announcedLastDay ?? null;
    let nextCheckOn: string | null = null;
    const lastDay = period.lastDay;

    if (lastDay === null) {
      if (nextAnnouncedEnd !== null) {
        events.push({
          kind: "ending",
          employmentId,
          lastDay: nextAnnouncedEnd,
          cancelled: true,
        });
        nextAnnouncedEnd = null;
      }
    } else if (lastDay > endLeadCutoff) {
      if (nextAnnouncedEnd !== null) {
        events.push({
          kind: "ending",
          employmentId,
          lastDay: nextAnnouncedEnd,
          cancelled: true,
        });
        nextAnnouncedEnd = null;
      }
      nextCheckOn = addCalendarDays(lastDay, -END_LEAD_DAYS);
    } else {
      nextCheckOn = null;
      if (nextAnnouncedEnd !== null) {
        if (nextAnnouncedEnd !== lastDay) {
          events.push({
            kind: "ending",
            employmentId,
            lastDay,
            cancelled: false,
          });
          nextAnnouncedEnd = lastDay;
        }
      } else if (lastDay >= endBackfillCutoff) {
        events.push({
          kind: "ending",
          employmentId,
          lastDay,
          cancelled: false,
        });
        nextAnnouncedEnd = lastDay;
      }
    }

    // 3. Zapis, aktualizacja albo usunięcie wiersza śledzącego zatrudnienie
    const shouldKeep = nextAnnouncedStart !== null || nextAnnouncedEnd !== null || nextCheckOn !== null;
    if (!row) {
      if (shouldKeep) {
        inserts.push({
          id: employmentId,
          contractId: nextContractId,
          announcedStartDate: nextAnnouncedStart,
          announcedLastDay: nextAnnouncedEnd,
          nextCheckOn,
        });
      }
    } else if (!shouldKeep) {
      deletes.push(row.id);
    } else if (
      nextContractId !== row.contractId ||
      nextAnnouncedStart !== row.announcedStartDate ||
      nextAnnouncedEnd !== row.announcedLastDay ||
      nextCheckOn !== row.nextCheckOn
    ) {
      updates.push({
        id: row.id,
        contractId: nextContractId,
        announcedStartDate: nextAnnouncedStart,
        announcedLastDay: nextAnnouncedEnd,
        nextCheckOn,
      });
    }
  }

  return { events, inserts, updates, deletes };
}
