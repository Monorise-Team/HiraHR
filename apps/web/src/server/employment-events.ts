import "server-only";
import { hirahrEmploymentEnding, hirahrEmploymentStarting, type EventEnvelope } from "@monorise-team/events";
import { uuidv7, withOrganizationSystem, withOutboxWorker, type PrismaClient, type Tx } from "@hirahr/db";
import {
  HIRAHR_EVENT_SOURCE,
  describeOutboxError,
  flushAbsenceOutbox,
  nextOutboxResourceVersion,
  writeOutboxEnvelope,
} from "./absence-events";
import { config } from "./config";
import { getDb } from "./db";
import { planEmploymentAnnouncements } from "./employment-events-helpers";
import { todayInPoland } from "./people-service";
import { isPersonRemoved } from "./person-removals";

/**
 * Integracja K-07 (ADR-0123): ogłaszanie początku i końca zatrudnienia pracownika do kanału zdarzeń
 * MonoriseCore (`hirahr.employment.starting` i `hirahr.employment.ending`).
 *
 * Zasada minimum danych: koperta niesie wyłącznie `employeeId`, jedną datę (`startDate` albo `lastDay`)
 * oraz `cancelled`, nigdy rodzaju umowy, stanowiska, wynagrodzenia, imion ani adresów e-mail.
 * Uzgodnienie odbywa się w tej samej transakcji co zmiana umowy (z blokadą doradczą per osoba),
 * a zdarzenia trafiają do wspólnego `outbox_events` (`resourceType: "employment"`).
 */

export const EMPLOYMENT_RESOURCE_TYPE = "employment" as const;
const DEFAULT_BATCH = 50;

function toDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function toDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * Uzgadnia wiersze `employment_announcements` jednej osoby z jej aktualnymi umowami
 * i dopisuje wynikowe zdarzenia `hirahr.employment.starting` / `hirahr.employment.ending`
 * do `outbox_events` w bieżącej transakcji.
 */
export async function recordEmploymentChanges(
  tx: Tx,
  organizationId: string,
  employeeId: string,
  today: string = todayInPoland(),
  occurredAt: Date = new Date(),
): Promise<EventEnvelope[]> {
  // Serializacja per osoba w obrębie firmy (po zapisie umowy w transakcji zmieniającej umowę)
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('hirahr:employment:' || ${organizationId} || ':' || ${employeeId}, 0))`;
  if (await isPersonRemoved(tx, organizationId, employeeId)) return [];

  const [contractRows, announcementRows] = await Promise.all([
    tx.employmentContract.findMany({
      where: { organizationId, employeeId },
      select: { id: true, startDate: true, endDate: true },
    }),
    tx.employmentAnnouncement.findMany({
      where: { organizationId, employeeId },
      select: {
        id: true,
        contractId: true,
        announcedStartDate: true,
        announcedLastDay: true,
        nextCheckOn: true,
        createdAt: true,
      },
    }),
  ]);

  const plan = planEmploymentAnnouncements({
    contracts: contractRows.map((row) => ({
      id: row.id,
      startDate: toDay(row.startDate),
      endDate: row.endDate ? toDay(row.endDate) : null,
    })),
    announcements: announcementRows.map((row) => ({
      id: row.id,
      contractId: row.contractId,
      announcedStartDate: row.announcedStartDate ? toDay(row.announcedStartDate) : null,
      announcedLastDay: row.announcedLastDay ? toDay(row.announcedLastDay) : null,
      nextCheckOn: row.nextCheckOn ? toDay(row.nextCheckOn) : null,
      createdAt: row.createdAt,
    })),
    today,
    generateId: uuidv7,
  });

  if (plan.deletes.length > 0) {
    await tx.employmentAnnouncement.deleteMany({
      where: { organizationId, id: { in: [...plan.deletes] } },
    });
  }

  for (const row of plan.updates) {
    await tx.employmentAnnouncement.update({
      where: { id: row.id },
      data: {
        contractId: row.contractId,
        announcedStartDate: row.announcedStartDate ? toDate(row.announcedStartDate) : null,
        announcedLastDay: row.announcedLastDay ? toDate(row.announcedLastDay) : null,
        nextCheckOn: row.nextCheckOn ? toDate(row.nextCheckOn) : null,
      },
    });
  }

  if (plan.inserts.length > 0) {
    await tx.employmentAnnouncement.createMany({
      data: plan.inserts.map((row) => ({
        id: row.id,
        organizationId,
        employeeId,
        contractId: row.contractId,
        announcedStartDate: row.announcedStartDate ? toDate(row.announcedStartDate) : null,
        announcedLastDay: row.announcedLastDay ? toDate(row.announcedLastDay) : null,
        nextCheckOn: row.nextCheckOn ? toDate(row.nextCheckOn) : null,
      })),
    });
  }

  const emitted: EventEnvelope[] = [];
  const nextVersionByResourceId = new Map<string, number>();

  for (const event of plan.events) {
    let resourceVersion = nextVersionByResourceId.get(event.employmentId);
    if (resourceVersion === undefined) {
      resourceVersion = await nextOutboxResourceVersion(
        tx,
        organizationId,
        EMPLOYMENT_RESOURCE_TYPE,
        event.employmentId,
      );
    }
    nextVersionByResourceId.set(event.employmentId, resourceVersion + 1);

    const envelope =
      event.kind === "starting"
        ? hirahrEmploymentStarting.create({
            id: uuidv7(),
            source: HIRAHR_EVENT_SOURCE,
            organizationId,
            resourceType: EMPLOYMENT_RESOURCE_TYPE,
            resourceId: event.employmentId,
            resourceVersion,
            occurredAt,
            data: {
              employeeId,
              startDate: event.startDate,
              cancelled: event.cancelled,
            },
          })
        : hirahrEmploymentEnding.create({
            id: uuidv7(),
            source: HIRAHR_EVENT_SOURCE,
            organizationId,
            resourceType: EMPLOYMENT_RESOURCE_TYPE,
            resourceId: event.employmentId,
            resourceVersion,
            occurredAt,
            data: {
              employeeId,
              lastDay: event.lastDay,
              cancelled: event.cancelled,
            },
          });

    await writeOutboxEnvelope(tx, organizationId, envelope);
    emitted.push(envelope);
  }

  return emitted;
}

export interface EmploymentAnnouncementsOptions {
  readonly db?: PrismaClient;
  readonly today?: string;
  /** Tylko wiersze tej firmy; bez niej — wszystkie firmy (proces w tle). */
  readonly organizationId?: string;
  readonly limit?: number;
  readonly warn?: (message: string) => void;
  /** Opcjonalny zamiennik wysyłki outboxu (używany w testach). */
  readonly flushOutbox?: (organizationId: string) => Promise<void>;
}

export interface EmploymentAnnouncementsSummary {
  readonly checked: number;
  readonly events: number;
  readonly failed: number;
}

/**
 * Sprawdza wiersze `employment_announcements` z datą `next_check_on <= dzisiaj`,
 * uzgadnia stan każdej osoby w osobnej transakcji `withOrganizationSystem` i uruchamia
 * wysyłkę outboxu dla firm, w których powstały nowe zdarzenia. Błąd jednej osoby nie zatrzymuje reszty.
 */
export async function runEmploymentAnnouncements(
  options: EmploymentAnnouncementsOptions = {},
): Promise<EmploymentAnnouncementsSummary> {
  const db = options.db ?? getDb();
  const today = options.today ?? todayInPoland();
  const limit = options.limit ?? DEFAULT_BATCH;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  const where = { nextCheckOn: { lte: toDate(today) } };
  const due = options.organizationId
    ? await withOrganizationSystem(db, options.organizationId, (tx) =>
        tx.employmentAnnouncement.findMany({
          where,
          orderBy: [{ nextCheckOn: "asc" }, { id: "asc" }],
          take: limit,
          select: { organizationId: true, employeeId: true },
        }),
      )
    : await withOutboxWorker(db, (tx) =>
        tx.employmentAnnouncement.findMany({
          where,
          orderBy: [{ nextCheckOn: "asc" }, { id: "asc" }],
          take: limit,
          select: { organizationId: true, employeeId: true },
        }),
      );

  const seen = new Set<string>();
  const people: { organizationId: string; employeeId: string }[] = [];
  for (const row of due) {
    const key = `${row.organizationId}:${row.employeeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push(row);
  }

  let checked = 0;
  let events = 0;
  let failed = 0;
  const orgsToFlush = new Set<string>();

  for (const person of people) {
    try {
      const emitted = await withOrganizationSystem(db, person.organizationId, (tx) =>
        recordEmploymentChanges(tx, person.organizationId, person.employeeId, today),
      );
      checked += 1;
      events += emitted.length;
      if (emitted.length > 0) {
        orgsToFlush.add(person.organizationId);
      }
    } catch (error) {
      failed += 1;
      warn(`[hirahr.employment-events] Nie udało się uzgodnić ogłoszeń zatrudnienia (${describeOutboxError(error)}).`);
    }
  }

  for (const organizationId of orgsToFlush) {
    if (options.flushOutbox) {
      await options.flushOutbox(organizationId);
    } else {
      await flushAbsenceOutbox({ ...(options.db ? { db: options.db } : {}), organizationId });
    }
  }

  return { checked, events, failed };
}

const processGlobal = globalThis as typeof globalThis & {
  __hirahrStopEmploymentAnnouncementsPolling?: (() => void) | null;
};

/** Cykliczne sprawdzanie ogłoszeń końca zatrudnienia (raz na proces), z tym samym odstępem co outbox zdarzeń. */
export function startEmploymentAnnouncementsPolling(intervalMs: number = config.outboxIntervalMs): () => void {
  if (processGlobal.__hirahrStopEmploymentAnnouncementsPolling) {
    return processGlobal.__hirahrStopEmploymentAnnouncementsPolling;
  }
  if (intervalMs <= 0) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tick = () => {
    if (stopped) return;
    void runEmploymentAnnouncements()
      .catch((error: unknown) => {
        console.error(
          `[hirahr.employment-events] Błąd cyklicznego sprawdzania ogłoszeń (${describeOutboxError(error)}).`,
        );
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
    if (processGlobal.__hirahrStopEmploymentAnnouncementsPolling === stop) {
      processGlobal.__hirahrStopEmploymentAnnouncementsPolling = null;
    }
  };
  processGlobal.__hirahrStopEmploymentAnnouncementsPolling = stop;
  return stop;
}
