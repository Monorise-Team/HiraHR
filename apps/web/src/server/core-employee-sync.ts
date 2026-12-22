import "server-only";
import type { CoreClient } from "@monorise-team/sdk";
import { withOrganizationSystem, withOutboxWorker, type PrismaClient, type Tx } from "@hirahr/db";
import { describeOutboxError } from "./absence-events";
import { config } from "./config";
import { getEmployeesSyncCoreClient } from "./core";
import { getDb } from "./db";
import { todayInPoland } from "./people-service";
import { isPersonRemoved } from "./person-removals";

/**
 * Zmiany kadrowe z umów HiraHR w Core (K-06, ADR-0106).
 *
 * Z umów pracownika wyliczamy stan dla Core: stanowisko z bieżącej umowy, grafik z etatu (poniedziałek–piątek,
 * 8 godzin × etat) i status zatrudnienia (`ACTIVE` przy obowiązującej umowie, `FORMER`, gdy ostatnia umowa się
 * skończyła i nie ma kolejnej). Konta logowania nie zmieniamy — to decyzja Ownera w Portalu.
 *
 * Zmiana umowy zapisuje w tej samej transakcji zadanie w `core_employee_sync`. Proces w tle (i wysyłka zaraz po
 * zapisie) wykonuje zadania z datą `next_run_on <= dzisiaj`, a potem przestawia zadanie na najbliższą przyszłą datę
 * zmiany umowy (np. aneks od 1 stycznia) albo je usuwa.
 */

const DAY_MINUTES = 480;
/** Po tylu nieudanych próbach kolejna jest dopiero następnego dnia (np. pracownik nieznany w Core). */
const MAX_SAME_DAY_ATTEMPTS = 5;
const DEFAULT_BATCH = 50;

export type WeekdayKey = "1" | "2" | "3" | "4" | "5" | "6" | "7";
export type CoreWorkSchedule = Record<WeekdayKey, number>;

export interface ContractForSync {
  readonly startDate: string;
  readonly endDate: string | null;
  readonly fteNumerator: number | null;
  readonly fteDenominator: number | null;
  readonly positionName: string | null;
}

export interface CoreEmployeeChanges {
  jobTitle?: string;
  workSchedule?: CoreWorkSchedule;
  status?: "ACTIVE" | "FORMER";
}

/** Grafik Core z etatu: dni robocze po 8 godzin × etat, weekend wolny. Bez poprawnego etatu — brak grafiku. */
export function scheduleFromFte(numerator: number | null, denominator: number | null): CoreWorkSchedule | null {
  if (!numerator || !denominator || numerator <= 0 || denominator <= 0 || numerator > denominator) return null;
  const minutes = Math.round((DAY_MINUTES * numerator) / denominator);
  return { "1": minutes, "2": minutes, "3": minutes, "4": minutes, "5": minutes, "6": 0, "7": 0 };
}

function isCurrent(contract: ContractForSync, today: string): boolean {
  return contract.startDate <= today && (contract.endDate === null || contract.endDate >= today);
}

/** Stan kadrowy dla Core na dzień `today` (RRRR-MM-DD) albo `null`, gdy niczego nie zmieniamy. */
export function computeCoreEmployeeChanges(
  contracts: readonly ContractForSync[],
  today: string,
): CoreEmployeeChanges | null {
  const current = contracts
    .filter((contract) => isCurrent(contract, today))
    .sort((a, b) => b.startDate.localeCompare(a.startDate))[0];
  if (current) {
    const changes: CoreEmployeeChanges = { status: "ACTIVE" };
    if (current.positionName) changes.jobTitle = current.positionName;
    const schedule = scheduleFromFte(current.fteNumerator, current.fteDenominator);
    if (schedule) changes.workSchedule = schedule;
    return changes;
  }
  const hasFuture = contracts.some((contract) => contract.startDate > today);
  const hasEnded = contracts.some((contract) => contract.endDate !== null && contract.endDate < today);
  return hasEnded && !hasFuture ? { status: "FORMER" } : null;
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Najbliższy przyszły dzień, w którym stan z umów się zmieni (początek umowy albo dzień po jej końcu). */
export function nextContractBoundary(contracts: readonly ContractForSync[], today: string): string | null {
  const candidates: string[] = [];
  for (const contract of contracts) {
    if (contract.startDate > today) candidates.push(contract.startDate);
    if (contract.endDate !== null && contract.endDate >= today) candidates.push(addDays(contract.endDate, 1));
  }
  return candidates.length === 0 ? null : candidates.sort()[0]!;
}

function toDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function toDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Zapisuje (w transakcji zmiany umowy) zadanie wysłania stanu kadrowego osoby do Core od dziś. */
export async function scheduleCoreEmployeeSync(
  tx: Tx,
  organizationId: string,
  employeeId: string,
  today: string = todayInPoland(),
): Promise<void> {
  if (await isPersonRemoved(tx, organizationId, employeeId)) return;
  await tx.coreEmployeeSync.upsert({
    where: { organizationId_employeeId: { organizationId, employeeId } },
    create: { organizationId, employeeId, nextRunOn: toDate(today) },
    update: { nextRunOn: toDate(today), attempts: 0, lastError: null },
  });
}

/**
 * Po zmianie nazwy stanowiska (w transakcji zmiany): synchronizacja od dziś wszystkich osób z bieżącą umową na tym
 * stanowisku. Dwa zapytania niezależnie od liczby osób; zadanie z przyszłą datą (np. aneks) przesuwa się na dziś,
 * a po wysyłce wraca na swoją datę. Zwraca liczbę osób.
 */
export async function scheduleCoreEmployeeSyncForPosition(
  tx: Tx,
  organizationId: string,
  positionId: string,
  today: string = todayInPoland(),
): Promise<number> {
  const day = toDate(today);
  const rows = await tx.employmentContract.findMany({
    where: { positionId, startDate: { lte: day }, OR: [{ endDate: null }, { endDate: { gte: day } }] },
    select: { employeeId: true },
    distinct: ["employeeId"],
  });
  const allEmployeeIds = rows.map((row) => row.employeeId);
  if (allEmployeeIds.length === 0) return 0;
  const removed = await tx.personRemoval.findMany({
    where: { organizationId, employeeId: { in: allEmployeeIds } },
    select: { employeeId: true },
  });
  const removedIds = new Set(removed.map((row) => row.employeeId));
  const employeeIds = allEmployeeIds.filter((id) => !removedIds.has(id));
  if (employeeIds.length === 0) return 0;
  await tx.coreEmployeeSync.updateMany({
    where: { employeeId: { in: employeeIds } },
    data: { nextRunOn: day, attempts: 0, lastError: null },
  });
  await tx.coreEmployeeSync.createMany({
    data: employeeIds.map((employeeId) => ({ organizationId, employeeId, nextRunOn: day })),
    skipDuplicates: true,
  });
  return employeeIds.length;
}

export interface CoreEmployeeSyncOptions {
  readonly db?: PrismaClient;
  readonly core?: Pick<CoreClient, "updateHrEmployee">;
  readonly today?: string;
  /** Tylko zadania tej firmy (wysyłka zaraz po zapisie); bez niej — wszystkie firmy (proces w tle). */
  readonly organizationId?: string;
  readonly limit?: number;
  readonly warn?: (message: string) => void;
}

export interface CoreEmployeeSyncSummary {
  readonly synced: number;
  readonly failed: number;
}

/** Wykonuje zadania z datą `next_run_on <= dzisiaj`. Nie rzuca wyjątków z powodu Core. */
export async function runCoreEmployeeSync(options: CoreEmployeeSyncOptions = {}): Promise<CoreEmployeeSyncSummary> {
  const db = options.db ?? getDb();
  const today = options.today ?? todayInPoland();
  const limit = options.limit ?? DEFAULT_BATCH;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const core = options.core ?? getEmployeesSyncCoreClient();

  const where = { nextRunOn: { lte: toDate(today) } };
  const due = options.organizationId
    ? await withOrganizationSystem(db, options.organizationId, (tx) =>
        tx.coreEmployeeSync.findMany({ where, orderBy: { nextRunOn: "asc" }, take: limit }),
      )
    : await withOutboxWorker(db, (tx) =>
        tx.coreEmployeeSync.findMany({ where, orderBy: { nextRunOn: "asc" }, take: limit }),
      );

  let synced = 0;
  let failed = 0;
  for (const job of due) {
    // Aktualizujemy tylko wtedy, gdy nikt w międzyczasie nie zmienił umów (ten sam `updatedAt`)
    const unchanged = { organizationId: job.organizationId, employeeId: job.employeeId, updatedAt: job.updatedAt };
    const result = await withOrganizationSystem(db, job.organizationId, async (tx) => {
      if (await isPersonRemoved(tx, job.organizationId, job.employeeId)) {
        await tx.coreEmployeeSync.deleteMany({ where: unchanged });
        return { removed: true as const, contracts: [] as ContractForSync[] };
      }
      const rows = await tx.employmentContract.findMany({
        where: { employeeId: job.employeeId },
        select: {
          startDate: true,
          endDate: true,
          fteNumerator: true,
          fteDenominator: true,
          position: { select: { name: true } },
        },
      });
      return {
        removed: false as const,
        contracts: rows.map((row): ContractForSync => ({
          startDate: toDay(row.startDate),
          endDate: row.endDate ? toDay(row.endDate) : null,
          fteNumerator: row.fteNumerator,
          fteDenominator: row.fteDenominator,
          positionName: row.position?.name ?? null,
        })),
      };
    });
    if (result.removed) continue;
    const contracts = result.contracts;

    try {
      const changes = computeCoreEmployeeChanges(contracts, today);
      if (changes) {
        await core.updateHrEmployee({
          path: { organizationId: job.organizationId, employeeId: job.employeeId },
          body: changes,
        });
      }
      const next = nextContractBoundary(contracts, today);
      await withOrganizationSystem(db, job.organizationId, (tx) =>
        next
          ? tx.coreEmployeeSync.updateMany({
              where: unchanged,
              data: { nextRunOn: toDate(next), attempts: 0, lastError: null },
            })
          : tx.coreEmployeeSync.deleteMany({ where: unchanged }),
      );
      synced += 1;
    } catch (error) {
      failed += 1;
      const attempts = job.attempts + 1;
      const errorText = describeOutboxError(error);
      warn(`[hirahr.core-sync] Nie udało się wysłać zmian kadrowych do Core (${errorText}).`);
      await withOrganizationSystem(db, job.organizationId, (tx) =>
        tx.coreEmployeeSync.updateMany({
          where: unchanged,
          data: {
            attempts,
            lastError: errorText.slice(0, 500),
            ...(attempts >= MAX_SAME_DAY_ATTEMPTS ? { nextRunOn: toDate(addDays(today, 1)) } : {}),
          },
        }),
      );
    }
  }
  return { synced, failed };
}

/** Wysyłka zaraz po zmianie umów jednej firmy; nigdy nie przerywa odpowiedzi dla osoby. */
export async function flushCoreEmployeeSync(organizationId: string): Promise<void> {
  try {
    await runCoreEmployeeSync({ organizationId });
  } catch (error) {
    console.warn(`[hirahr.core-sync] Błąd wysyłki zmian kadrowych (${describeOutboxError(error)}).`);
  }
}

const processGlobal = globalThis as typeof globalThis & {
  __hirahrStopCoreEmployeeSyncPolling?: (() => void) | null;
};

/** Cykliczne wykonywanie zadań (raz na proces), z tym samym odstępem co outbox zdarzeń. */
export function startCoreEmployeeSyncPolling(intervalMs: number = config.outboxIntervalMs): () => void {
  if (processGlobal.__hirahrStopCoreEmployeeSyncPolling) return processGlobal.__hirahrStopCoreEmployeeSyncPolling;
  if (intervalMs <= 0) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tick = () => {
    if (stopped) return;
    void runCoreEmployeeSync()
      .catch((error: unknown) => {
        console.error(`[hirahr.core-sync] Błąd cyklicznej synchronizacji (${describeOutboxError(error)}).`);
      })
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(tick, intervalMs);
        timer.unref?.();
      });
  };
  timer = setTimeout(tick, intervalMs);
  timer.unref?.();
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    processGlobal.__hirahrStopCoreEmployeeSyncPolling = null;
  };
  processGlobal.__hirahrStopCoreEmployeeSyncPolling = stop;
  return stop;
}
