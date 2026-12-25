import "server-only";
import {
  coreEvents,
  createEventConsumer,
  createEventFeedPoller,
  defineEventCatalog,
  type EventConsumer,
  type EventEnvelope,
  type EventFeedPoller,
  type EventHandler,
  type EventHandlers,
  type FeedPage,
  kivotasksEvents,
  timotimeEvents,
} from "@monorise-team/events";
import type { CoreClient } from "@monorise-team/sdk";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import type { Tx } from "@hirahr/db";
import { config } from "./config";
import { getMachineCoreClient } from "./core";
import { invalidateDirectoryCache } from "./core-directory";
import { getDb } from "./db";
import { invalidatePermissionCache } from "./permissions";
import { invalidateCompanyCalendarCache } from "./company-calendar";
import { shouldSkipCompany, wakeDataDeletions } from "./data-deletions";
import { wakeDataExports } from "./data-exports";
import { saveEmployeeProjectMonth, saveKivotasksProject, type LaborCostEventTx } from "./labor-cost-events";
import { removePersonInTx } from "./person-removals";
import { saveApprovedTimesheet, saveReopenedTimesheet, type TimesheetEventTx } from "./timesheet-events";

const CORE_EVENT_CONSUMER_NAME = "hirahr";
const CORE_FEED_CURSOR_ID = "core";
const DEFAULT_FEED_LIMIT = 100;

/** Zdarzenia Core, miesiące czasu pracy z TimoTime (K-11, ADR-0122) i czas na projektach z KivoTasks (ADR-0128). */
const HIRAHR_FEED_CATALOG = defineEventCatalog([
  ...coreEvents.definitions,
  ...timotimeEvents.definitions,
  ...kivotasksEvents.definitions,
]);

type HiraHREventHandlers = EventHandlers<typeof HIRAHR_FEED_CATALOG.definitions, EventFeedTx>;

/** Minimalny podzbiór klienta transakcji potrzebny odbiorcy zdarzeń (ułatwia wstrzyknięcie atrapy w testach). */
export interface EventFeedTx {
  processedEvent: {
    findUnique(args: { where: { consumer_eventId: { consumer: string; eventId: string } } }): Promise<unknown | null>;
    create(args: { data: { consumer: string; eventId: string; processedAt: Date } }): Promise<unknown>;
  };
  /** Zapis danych z innych produktów i usuwanie danych osoby; atrapy w testach zdarzeń Core mogą je pominąć. */
  $executeRaw?: Tx["$executeRaw"];
  $queryRaw?: Tx["$queryRaw"];
}

function requireRawTx(tx: EventFeedTx): TimesheetEventTx & LaborCostEventTx {
  if (!tx.$executeRaw) throw new Error("Klient transakcji kanału zdarzeń nie udostępnia $executeRaw");
  return {
    $executeRaw: tx.$executeRaw.bind(tx),
    ...(tx.$queryRaw ? { $queryRaw: tx.$queryRaw.bind(tx) } : {}),
  };
}

/** Minimalny podzbiór klienta bazy danych potrzebny kanałowi zdarzeń Core (bez danych firmowych i bez RLS). */
export interface EventFeedDb {
  $transaction<R>(fn: (tx: EventFeedTx) => Promise<R>): Promise<R>;
  eventFeedCursor: {
    findUnique(args: { where: { id: string } }): Promise<{ sequence: string } | null>;
    upsert(args: {
      where: { id: string };
      create: { id: string; sequence: string };
      update: { sequence: string };
    }): Promise<unknown>;
  };
}

export interface CreateCoreEventPollerOptions {
  db?: EventFeedDb;
  core?: Pick<CoreClient, "listProductEvents">;
  fetchPage?: (after: string | null, limit: number) => Promise<FeedPage>;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

/** Spóźnione zdarzenie nie może odtworzyć danych firmy, które usunięto po końcu umowy (K-26, ADR-0120). */
function skipRemovedCompanies(handlers: HiraHREventHandlers): HiraHREventHandlers {
  const guarded = Object.entries(handlers).map(([type, handler]) => {
    const run = handler as EventHandler<EventEnvelope, EventFeedTx>;
    const guardedRun: typeof run = async (event, context) => {
      if (await shouldSkipCompany(context.tx, event.organizationId)) return;
      await run(event, context);
    };
    return [type, guardedRun];
  });
  return Object.fromEntries(guarded) as HiraHREventHandlers;
}

/**
 * Tworzy idempotentnego odbiorcę zdarzeń z MonoriseCore (`@monorise-team/events`).
 * Zapisuje przetworzone identyfikatory w `processed_events`, a po zdarzeniu zmiany uprawnień
 * natychmiast unieważnia pamięć podręczną migawek uprawnień dla firmy i konta. Zatwierdzone i ponownie otwarte
 * miesiące czasu pracy z TimoTime zapisuje w `employee_timesheets` w tej samej transakcji (`timesheet-events.ts`),
 * a projekty i czas osób na projektach z KivoTasks w tabelach kosztów pracy (`labor-cost-events.ts`).
 * Zdarzenia `organization.data_export.requested` i `organization.data_deletion.requested` tylko budzą pętlę, która
 * odbiera zlecenie z Core.
 *
 * Zdarzenia firmy, której dane usunięto po końcu umowy, są pomijane (`skipRemovedCompanies`).
 */
export function createCoreEventConsumer(db: EventFeedDb): EventConsumer {
  return createEventConsumer<EventFeedTx, typeof HIRAHR_FEED_CATALOG.definitions>({
    consumer: CORE_EVENT_CONSUMER_NAME,
    catalog: HIRAHR_FEED_CATALOG,
    transaction: (work) => db.$transaction(work),
    processed: {
      isProcessed: async (tx, consumer, eventId) =>
        Boolean(
          await tx.processedEvent.findUnique({
            where: { consumer_eventId: { consumer, eventId } },
          }),
        ),
      markProcessed: async (tx, consumer, eventId, processedAt) => {
        await tx.processedEvent.create({
          data: { consumer, eventId, processedAt },
        });
      },
    },
    handlers: skipRemovedCompanies({
      // Kalendarz dni wolnych firmy się zmienił (ADR-0107): następne liczenie urlopu pobierze go z Core
      "organization.calendar.updated": async (event) => {
        if (event.organizationId) {
          invalidateCompanyCalendarCache({ organizationId: event.organizationId, year: event.data.year });
        }
      },
      "organization.permissions.changed": async (event) => {
        invalidatePermissionCache({
          organizationId: event.organizationId ?? undefined,
          accountId: event.resourceId,
        });
      },
      "organization.data_export.requested": async () => wakeDataExports(),
      "organization.data_deletion.requested": async () => wakeDataDeletions(),
      "organization.employee.anonymized": async (event, { tx }) => {
        if (!event.organizationId || event.source !== "core" || event.resourceType !== "employee") return;
        if (!tx.$executeRaw || !tx.$queryRaw) {
          throw new Error("Klient transakcji kanału zdarzeń nie pozwala usunąć danych osoby");
        }
        await removePersonInTx(
          { $executeRaw: tx.$executeRaw.bind(tx), $queryRaw: tx.$queryRaw.bind(tx) },
          {
            requestId: event.data.requestId,
            organizationId: event.organizationId,
            employeeId: event.resourceId,
            accountId: event.data.accountId,
          },
          new Date(event.occurredAt),
        );
        // W katalogu Core jest już „Usunięta osoba #1”, bez członkostw w jednostkach
        invalidateDirectoryCache(event.organizationId);
      },
      "timotime.timesheet.approved": (event, { tx }) => saveApprovedTimesheet(requireRawTx(tx), event),
      "timotime.timesheet.reopened": (event, { tx }) => saveReopenedTimesheet(requireRawTx(tx), event),
      "kivotasks.project.changed": (event, { tx }) => saveKivotasksProject(requireRawTx(tx), event),
      "kivotasks.time_log.project_month_changed": (event, { tx }) => saveEmployeeProjectMonth(requireRawTx(tx), event),
    }),
  });
}

/**
 * Tworzy poller pobierający numerowany kanał zdarzeń produktu `hirahr` z MonoriseCore
 * (`GET /core/v1/products/hirahr/events`) i zapisujący kursor w tabeli `event_feed_cursors`.
 */
export function createCoreEventPoller(options: CreateCoreEventPollerOptions = {}): EventFeedPoller {
  const db = options.db ?? getDb();
  const consumer = createCoreEventConsumer(db);
  const fetchPage =
    options.fetchPage ??
    ((after: string | null, limit: number) => {
      const core = options.core ?? getMachineCoreClient();
      return core.listProductEvents({
        path: { productKey: HIRAHR_PERMISSIONS.product },
        query: { ...(after ? { cursor: after } : {}), limit },
      });
    });

  return createEventFeedPoller({
    consumer,
    cursor: {
      load: async () => {
        const row = await db.eventFeedCursor.findUnique({ where: { id: CORE_FEED_CURSOR_ID } });
        return row?.sequence ?? null;
      },
      save: async (sequence) => {
        await db.eventFeedCursor.upsert({
          where: { id: CORE_FEED_CURSOR_ID },
          create: { id: CORE_FEED_CURSOR_ID, sequence },
          update: { sequence },
        });
      },
    },
    fetchPage,
    limit: DEFAULT_FEED_LIMIT,
    ...(options.intervalMs !== undefined
      ? { intervalMs: options.intervalMs }
      : config.eventFeedIntervalMs > 0
        ? { intervalMs: config.eventFeedIntervalMs }
        : {}),
    onError:
      options.onError ??
      ((error) => {
        console.error("Błąd podczas pobierania zdarzeń z MonoriseCore:", error);
      }),
  });
}

// Strażnik „jeden poller na proces” we wspólnym obiekcie procesu (osobne kopie modułów w Next.js, HMR)
const processGlobal = globalThis as typeof globalThis & { __hirahrStopCoreEventPolling?: (() => void) | null };

/**
 * Uruchamia cykliczne odpytywanie kanału zdarzeń Core raz na proces, gdy `config.eventFeedIntervalMs > 0`.
 * Zwraca funkcję zatrzymującą odpytywanie.
 */
export function startCoreEventPolling(options: CreateCoreEventPollerOptions = {}): () => void {
  if (processGlobal.__hirahrStopCoreEventPolling) {
    return processGlobal.__hirahrStopCoreEventPolling;
  }

  const intervalMs = options.intervalMs ?? config.eventFeedIntervalMs;
  if (intervalMs <= 0) {
    return () => {};
  }

  const poller = createCoreEventPoller({ ...options, intervalMs });
  const stop = poller.start();
  const wrappedStop = () => {
    stop();
    if (processGlobal.__hirahrStopCoreEventPolling === wrappedStop) {
      processGlobal.__hirahrStopCoreEventPolling = null;
    }
  };
  processGlobal.__hirahrStopCoreEventPolling = wrappedStop;
  return wrappedStop;
}
