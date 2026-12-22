import "server-only";
import {
  createOutboxRelay,
  hirahrAbsenceApproved,
  hirahrAbsenceCancelled,
  toOutboxRecord,
  type EventEnvelope,
  type OutboxRecord,
  type OutboxRelayFailure,
} from "@monorise-team/events";
import { CoreApiError, type CoreClient } from "@monorise-team/sdk";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { uuidv7, withOutboxWorker, type Prisma, type PrismaClient, type Tx } from "@hirahr/db";
import { config } from "./config";
import { getMachineCoreClient } from "./core";
import { CoreMachineTokenError } from "./core-machine";
import { getDb } from "./db";

/**
 * Integracja K-05 (ADR-0045, ADR-0105): publikacja zatwierdzonych i anulowanych nieobecności
 * do kanału zdarzeń MonoriseCore (`POST /core/v1/products/hirahr/events`, zakres `core:events.publish`).
 *
 * Zasada minimum danych: koperta przenosi wyłącznie `employeeId`, `startDate` i `endDate`
 * (`YYYY-MM-DD`, włącznie), nigdy rodzaj nieobecności (np. zwolnienie lekarskie), uwagi, imiona
 * ani adresy e-mail. Wiersz `outbox_events` powstaje w tej samej transakcji `withUser` co zmiana
 * nieobecności, po zatwierdzeniu transakcji wysyłany jest best-effort, a niewysłane wiersze są
 * ponawiane cyklicznie z wykładniczym backoffem.
 */

export const HIRAHR_EVENT_SOURCE = HIRAHR_PERMISSIONS.product;
export const ABSENCE_EVENT_SOURCE = HIRAHR_EVENT_SOURCE;
export const ABSENCE_RESOURCE_TYPE = "absence" as const;

/** Maksymalna liczba kopert w jednym wywołaniu `publishProductEvents` (limit Core API = 50). */
export const OUTBOX_BATCH_SIZE = 50;

/** Krótki limit czasu pojedynczego żądania wysyłki partii do Core API (ms). */
export const DEFAULT_OUTBOX_PUBLISH_TIMEOUT_MS = 3_000;

/** Początkowy odstęp ponowienia po błędzie przejściowym (1 s, rośnie wykładniczo). */
export const DEFAULT_OUTBOX_BASE_BACKOFF_MS = 1_000;

/** Górna granica odstępu ponowienia po kolejnych błędach przejściowych (5 min). */
export const DEFAULT_OUTBOX_MAX_BACKOFF_MS = 300_000;

/** Krótka dzierżawa pobranej partii chroniąca przed podwójną wysyłką przy równoległych instancjach. */
export const DEFAULT_OUTBOX_LEASE_MS = 30_000;

const MAX_DRAIN_BATCHES_PER_TICK = 20;
const MAX_LAST_ERROR_LENGTH = 500;

export interface AbsenceEventState {
  readonly id: string;
  readonly organizationId: string;
  readonly employeeId: string;
  readonly startDate: string;
  readonly endDate: string;
  /** Czy nieobecność obowiązuje (`status === "APPROVED"`). */
  readonly effective: boolean;
}

export interface RecordAbsenceTransitionInput {
  readonly previous: AbsenceEventState | null;
  readonly next: AbsenceEventState | null;
  readonly occurredAt?: Date;
}

export interface AbsenceEventSpec {
  readonly kind: "approved" | "cancelled";
  readonly organizationId: string;
  readonly resourceId: string;
  readonly data: {
    readonly employeeId: string;
    readonly startDate: string;
    readonly endDate: string;
  };
}

/** Minimalny wycinek transakcji potrzebny do zapisania zdarzenia w `outbox_events`. */
export type OutboxWriteTx = Pick<Tx, "outboxEvent">;

export interface OutboxBackoffOptions {
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface AbsenceOutboxRunnerOptions extends OutboxBackoffOptions {
  readonly db?: PrismaClient;
  readonly core?: Pick<CoreClient, "publishProductEvents">;
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly timeoutMs?: number;
  readonly leaseMs?: number;
  readonly now?: () => Date;
  readonly warn?: (message: string) => void;
  readonly logPermanentError?: (message: string) => void;
  /**
   * Tylko wiersze tej firmy. Wysyłka zaraz po zapisie dotyczy firmy, której zmiana właśnie się zatwierdziła;
   * pełne opróżnianie outboxu (wszystkie firmy) zostaje cyklicznemu ponawianiu.
   */
  readonly organizationId?: string;
}

export interface OutboxDrainSummary {
  readonly batches: number;
  readonly fetched: number;
  readonly published: number;
  readonly failed: readonly OutboxRelayFailure[];
}

export interface AbsenceOutboxRunner {
  runOnce(): Promise<OutboxDrainSummary>;
}

export interface StartAbsenceOutboxPollingOptions extends AbsenceOutboxRunnerOptions {
  readonly intervalMs?: number;
  readonly onError?: (error: unknown) => void;
}

/**
 * Wylicza wykładniczy odstęp kolejnej próby (`base * 2^(attempts - 1)` z limitem `maxBackoffMs`).
 */
export function computeOutboxBackoffMs(attempts: number, options: OutboxBackoffOptions = {}): number {
  const base = options.baseBackoffMs ?? DEFAULT_OUTBOX_BASE_BACKOFF_MS;
  const max = options.maxBackoffMs ?? DEFAULT_OUTBOX_MAX_BACKOFF_MS;
  if (base <= 0 || max <= 0) return 0;
  const exponent = Math.max(0, Math.min(30, Math.floor(attempts) - 1));
  return Math.min(max, base * 2 ** exponent);
}

/**
 * Zwraca opis błędu bez danych osobowych, sekretów ani treści żądania (najwyżej 500 znaków).
 */
export function describeOutboxError(error: unknown): string {
  let summary: string;
  if (error instanceof CoreApiError) {
    summary = `CoreApiError (HTTP ${error.status}, ${error.code}, requestId=${error.requestId})`;
  } else if (error instanceof CoreMachineTokenError) {
    const parts = [error.status !== undefined ? `HTTP ${error.status}` : null, error.code ?? null].filter(Boolean);
    summary = parts.length > 0 ? `CoreMachineTokenError (${parts.join(", ")})` : "CoreMachineTokenError";
  } else if (error instanceof Error) {
    summary = error.name || "Error";
  } else {
    summary = "UnknownError";
  }
  return summary.slice(0, MAX_LAST_ERROR_LENGTH);
}

/**
 * Wyznacza zdarzenie K-05 wynikające ze zmiany stanu nieobecności:
 * - przejście z nieobowiązującej w obowiązującą albo zmiana dat obowiązującej -> `approved`,
 * - przejście z obowiązującej w nieobowiązującą (wycofanie, anulowanie, usunięcie) -> `cancelled`
 *   z datami, które przestają obowiązywać,
 * - wnioski oczekujące i odrzucone bez wcześniejszego zatwierdzenia -> `null`.
 */
export function resolveAbsenceEventSpec(input: RecordAbsenceTransitionInput): AbsenceEventSpec | null {
  const prev = input.previous;
  const next = input.next;
  const wasEffective = Boolean(prev?.effective);
  const isEffective = Boolean(next?.effective);

  if (!wasEffective && !isEffective) {
    return null;
  }

  if (!wasEffective && next && isEffective) {
    return {
      kind: "approved",
      organizationId: next.organizationId,
      resourceId: next.id,
      data: {
        employeeId: next.employeeId,
        startDate: next.startDate,
        endDate: next.endDate,
      },
    };
  }

  if (prev && wasEffective && !isEffective) {
    return {
      kind: "cancelled",
      organizationId: prev.organizationId,
      resourceId: prev.id,
      data: {
        employeeId: prev.employeeId,
        startDate: prev.startDate,
        endDate: prev.endDate,
      },
    };
  }

  if (prev && next && wasEffective && isEffective) {
    if (prev.employeeId === next.employeeId && prev.startDate === next.startDate && prev.endDate === next.endDate) {
      return null;
    }
    return {
      kind: "approved",
      organizationId: next.organizationId,
      resourceId: next.id,
      data: {
        employeeId: next.employeeId,
        startDate: next.startDate,
        endDate: next.endDate,
      },
    };
  }

  return null;
}

/**
 * Wyznacza kolejny numer `resourceVersion` w `outbox_events` dla danego zasobu firmy.
 */
export async function nextOutboxResourceVersion(
  tx: OutboxWriteTx,
  organizationId: string,
  resourceType: string,
  resourceId: string,
): Promise<number> {
  const aggregate = await tx.outboxEvent.aggregate({
    where: {
      organizationId,
      resourceType,
      resourceId,
    },
    _max: { resourceVersion: true },
  });
  return (aggregate._max.resourceVersion ?? 0) + 1;
}

/**
 * Zapisuje gotową kopertę zdarzenia produktu w `outbox_events` w bieżącej transakcji.
 */
export async function writeOutboxEnvelope(
  tx: OutboxWriteTx,
  organizationId: string,
  envelope: EventEnvelope,
): Promise<EventEnvelope> {
  const record = toOutboxRecord(envelope);

  await tx.outboxEvent.create({
    data: {
      id: record.id,
      organizationId,
      type: record.type,
      version: record.version,
      resourceType: record.resourceType,
      resourceId: record.resourceId,
      resourceVersion: record.resourceVersion,
      payload: record.payload as Prisma.InputJsonObject,
      occurredAt: record.occurredAt,
      nextAttemptAt: record.occurredAt,
    },
  });

  return envelope;
}

/**
 * Zapisuje w `outbox_events` (w bieżącej transakcji `withUser`) zdarzenie `hirahr.absence.approved`
 * albo `hirahr.absence.cancelled` z kolejnym numerem `resourceVersion` dla danej nieobecności.
 * Zwraca utworzoną kopertę albo `null`, gdy zmiana nie emituje zdarzenia.
 */
export async function recordAbsenceTransition(
  tx: OutboxWriteTx,
  input: RecordAbsenceTransitionInput,
): Promise<EventEnvelope | null> {
  const spec = resolveAbsenceEventSpec(input);
  if (!spec) return null;

  const resourceVersion = await nextOutboxResourceVersion(
    tx,
    spec.organizationId,
    ABSENCE_RESOURCE_TYPE,
    spec.resourceId,
  );
  const occurredAt = input.occurredAt ?? new Date();
  const definition = spec.kind === "approved" ? hirahrAbsenceApproved : hirahrAbsenceCancelled;
  const envelope = definition.create({
    id: uuidv7(),
    source: ABSENCE_EVENT_SOURCE,
    organizationId: spec.organizationId,
    resourceType: ABSENCE_RESOURCE_TYPE,
    resourceId: spec.resourceId,
    resourceVersion,
    occurredAt,
    data: {
      employeeId: spec.data.employeeId,
      startDate: spec.data.startDate,
      endDate: spec.data.endDate,
    },
  });

  return writeOutboxEnvelope(tx, spec.organizationId, envelope);
}

function isPermanentCoreRejection(error: unknown): error is CoreApiError {
  return error instanceof CoreApiError && (error.status === 409 || error.status === 422);
}

function canIsolatePerEvent(error: unknown): boolean {
  return error instanceof CoreApiError && (error.status === 403 || error.status === 409 || error.status === 422);
}

function toPublishItem(envelope: EventEnvelope) {
  if (!envelope.organizationId) {
    throw new Error(`Brak organizationId w kopercie zdarzenia outbox (${envelope.id})`);
  }
  return {
    id: envelope.id,
    organizationId: envelope.organizationId,
    type: envelope.type,
    version: envelope.version,
    resourceType: envelope.resourceType,
    resourceId: envelope.resourceId,
    resourceVersion: envelope.resourceVersion,
    occurredAt: envelope.occurredAt,
    data: envelope.data,
  };
}

function resourceKey(envelope: Pick<EventEnvelope, "organizationId" | "resourceType" | "resourceId">): string {
  return `${envelope.organizationId ?? ""}:${envelope.resourceType}:${envelope.resourceId}`;
}

/**
 * Tworzy wykonawcę wysyłającego oczekujące zdarzenia z `outbox_events` do MonoriseCore
 * w partiach do 50 zdarzeń, z zachowaniem kolejności wersji w obrębie jednej nieobecności,
 * wykładniczym backoffem dla błędów przejściowych oraz trwałym oznaczeniem `failed_at` dla `409`/`422`.
 */
export function createAbsenceOutboxRunner(options: AbsenceOutboxRunnerOptions = {}): AbsenceOutboxRunner {
  const db = options.db ?? getDb();
  const batchSize = Math.min(OUTBOX_BATCH_SIZE, Math.max(1, options.batchSize ?? OUTBOX_BATCH_SIZE));
  const maxBatches = Math.max(1, options.maxBatches ?? MAX_DRAIN_BATCHES_PER_TICK);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OUTBOX_PUBLISH_TIMEOUT_MS;
  const leaseMs = options.leaseMs ?? DEFAULT_OUTBOX_LEASE_MS;
  const getNow = options.now ?? (() => new Date());
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const logPermanentError = options.logPermanentError ?? ((message: string) => console.error(message));
  const organizationFilter = options.organizationId ?? null;

  const attemptsById = new Map<string, number>();

  async function markRowsTransientFailure(ids: readonly string[], error: unknown): Promise<void> {
    if (ids.length === 0) return;
    const now = getNow();
    const errorText = describeOutboxError(error);
    await withOutboxWorker(db, async (tx) => {
      for (const id of ids) {
        const nextAttempts = (attemptsById.get(id) ?? 0) + 1;
        const delayMs = computeOutboxBackoffMs(nextAttempts, options);
        await tx.outboxEvent.updateMany({
          where: { id, publishedAt: null, failedAt: null },
          data: {
            attempts: nextAttempts,
            nextAttemptAt: new Date(now.getTime() + delayMs),
            lastError: errorText,
          },
        });
      }
    });
  }

  async function deferBlockedRow(id: string, errorText: string): Promise<void> {
    const now = getNow();
    const delayMs = computeOutboxBackoffMs((attemptsById.get(id) ?? 0) + 1, options);
    await withOutboxWorker(db, async (tx) => {
      await tx.outboxEvent.updateMany({
        where: { id, publishedAt: null, failedAt: null },
        data: {
          nextAttemptAt: new Date(now.getTime() + delayMs),
          lastError: errorText,
        },
      });
    });
  }

  async function markRowPermanentFailure(
    id: string,
    error: unknown,
    meta?: Pick<EventEnvelope, "type" | "resourceType" | "resourceId" | "resourceVersion">,
  ): Promise<void> {
    const now = getNow();
    const errorText = describeOutboxError(error);
    const nextAttempts = (attemptsById.get(id) ?? 0) + 1;
    await withOutboxWorker(db, async (tx) => {
      await tx.outboxEvent.updateMany({
        where: { id, publishedAt: null, failedAt: null },
        data: {
          attempts: nextAttempts,
          failedAt: now,
          lastError: errorText,
        },
      });
    });
    const resourceInfo = meta
      ? `, type=${meta.type}, resource=${meta.resourceType}:${meta.resourceId}@v${meta.resourceVersion}`
      : "";
    logPermanentError(
      `[hirahr.outbox] Trwały błąd publikacji zdarzenia do MonoriseCore (id=${id}${resourceInfo}, ${errorText}).`,
    );
  }

  async function sendBatchToCore(envelopes: readonly EventEnvelope[]): Promise<void> {
    const core = options.core ?? getMachineCoreClient();
    await core.publishProductEvents({
      path: { productKey: ABSENCE_EVENT_SOURCE },
      body: { events: envelopes.map(toPublishItem) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  const relay = createOutboxRelay({
    source: ABSENCE_EVENT_SOURCE,
    batchSize,
    now: getNow,
    fetchPending: async (limit): Promise<readonly OutboxRecord[]> => {
      attemptsById.clear();
      const now = getNow();
      const leaseUntil = new Date(now.getTime() + leaseMs);
      const rows = await withOutboxWorker(db, async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT o."id"::text AS "id"
          FROM "public"."outbox_events" o
          WHERE o."published_at" IS NULL
            AND o."failed_at" IS NULL
            AND o."next_attempt_at" <= ${now}
            AND (${organizationFilter}::uuid IS NULL OR o."organization_id" = ${organizationFilter}::uuid)
            AND NOT EXISTS (
              SELECT 1
              FROM "public"."outbox_events" prior
              WHERE prior."organization_id" = o."organization_id"
                AND prior."resource_type" = o."resource_type"
                AND prior."resource_id" = o."resource_id"
                AND prior."resource_version" < o."resource_version"
                AND prior."published_at" IS NULL
                AND prior."failed_at" IS NULL
                AND prior."next_attempt_at" > ${now}
            )
          ORDER BY o."occurred_at" ASC, o."resource_version" ASC, o."id" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        `;
        if (locked.length === 0) return [];
        const ids = locked.map((row) => row.id);
        await tx.outboxEvent.updateMany({
          where: { id: { in: ids } },
          data: { nextAttemptAt: leaseUntil },
        });
        return tx.outboxEvent.findMany({
          where: { id: { in: ids } },
          orderBy: [{ occurredAt: "asc" }, { resourceVersion: "asc" }, { id: "asc" }],
        });
      });

      return rows.map((row) => {
        attemptsById.set(row.id, row.attempts);
        return {
          id: row.id,
          organizationId: row.organizationId,
          type: row.type,
          version: row.version,
          resourceType: row.resourceType,
          resourceId: row.resourceId,
          resourceVersion: row.resourceVersion,
          payload: (row.payload ?? {}) as Record<string, unknown>,
          occurredAt: row.occurredAt,
          publishedAt: row.publishedAt,
        };
      });
    },
    publish: async (envelopes) => {
      try {
        await sendBatchToCore(envelopes);
        return;
      } catch (batchError) {
        // Przy 403/409/422 w partii wieloelementowej wysyłamy pojedynczo, by jeden błędny wiersz nie blokował reszty.
        if (envelopes.length > 1 && canIsolatePerEvent(batchError)) {
          const failedIds: string[] = [];
          const blockedResources = new Set<string>();
          for (const envelope of envelopes) {
            const key = resourceKey(envelope);
            if (blockedResources.has(key)) {
              failedIds.push(envelope.id);
              await deferBlockedRow(envelope.id, "Deferred behind earlier unpublished resource version");
              continue;
            }
            try {
              await sendBatchToCore([envelope]);
            } catch (itemError) {
              failedIds.push(envelope.id);
              if (isPermanentCoreRejection(itemError)) {
                await markRowPermanentFailure(envelope.id, itemError, envelope);
              } else {
                blockedResources.add(key);
                await markRowsTransientFailure([envelope.id], itemError);
                warn(
                  `[hirahr.outbox] Nie udało się opublikować zdarzenia do MonoriseCore (id=${envelope.id}, ${describeOutboxError(itemError)}).`,
                );
              }
            }
          }
          return failedIds.length > 0 ? { failedIds } : undefined;
        }

        if (envelopes.length === 1 && isPermanentCoreRejection(batchError)) {
          const only = envelopes[0]!;
          await markRowPermanentFailure(only.id, batchError, only);
          return { failedIds: [only.id] };
        }

        const ids = envelopes.map((envelope) => envelope.id);
        await markRowsTransientFailure(ids, batchError);
        warn(
          `[hirahr.outbox] Nie udało się opublikować partii ${ids.length} zdarzeń do MonoriseCore (${describeOutboxError(batchError)}); zaplanowano ponowienie.`,
        );
        return { failedIds: ids };
      }
    },
    markPublished: async (ids, publishedAt) => {
      if (ids.length === 0) return;
      await withOutboxWorker(db, async (tx) => {
        await tx.outboxEvent.updateMany({
          where: { id: { in: [...ids] } },
          data: { publishedAt, lastError: null },
        });
      });
    },
  });

  let activeLoop: Promise<OutboxDrainSummary> | null = null;
  let rerunNeeded = false;

  async function executeDrainPass(): Promise<OutboxDrainSummary> {
    let batches = 0;
    let fetched = 0;
    let published = 0;
    const failed: OutboxRelayFailure[] = [];

    for (let index = 0; index < maxBatches; index += 1) {
      const result = await relay.runOnce();
      if (result.fetched === 0) break;
      batches += 1;
      fetched += result.fetched;
      published += result.published;
      for (const item of result.failed) {
        failed.push(item);
        if (item.reason === "invalid" && item.id) {
          await markRowPermanentFailure(item.id, item.error);
        }
      }
      if (result.fetched < batchSize || (result.published === 0 && result.failed.length > 0)) {
        break;
      }
    }

    return { batches, fetched, published, failed };
  }

  return {
    runOnce(): Promise<OutboxDrainSummary> {
      if (activeLoop) {
        rerunNeeded = true;
        return activeLoop;
      }
      activeLoop = (async () => {
        let lastSummary: OutboxDrainSummary;
        try {
          do {
            rerunNeeded = false;
            lastSummary = await executeDrainPass();
          } while (rerunNeeded);
          return lastSummary;
        } finally {
          activeLoop = null;
          rerunNeeded = false;
        }
      })();
      return activeLoop;
    },
  };
}

let defaultRunner: AbsenceOutboxRunner | null = null;

function getDefaultAbsenceOutboxRunner(): AbsenceOutboxRunner {
  defaultRunner ??= createAbsenceOutboxRunner();
  return defaultRunner;
}

/** Resetuje domyślny wykonawca outboxu (używane w testach). */
export function resetAbsenceOutboxRunnerForTests(): void {
  defaultRunner = null;
}

/**
 * Wysyła oczekujące zdarzenia z `outbox_events` w trybie best-effort zaraz po zatwierdzeniu transakcji
 * (z `organizationId` tylko zdarzenia tej firmy).
 * Nigdy nie rzuca wyjątku, więc przejściowa niedostępność Core nie przerywa odpowiedzi HTTP użytkownika.
 */
export async function flushAbsenceOutbox(options?: AbsenceOutboxRunnerOptions): Promise<void> {
  const runner = options ? createAbsenceOutboxRunner(options) : getDefaultAbsenceOutboxRunner();
  const warn = options?.warn ?? ((message: string) => console.warn(message));
  try {
    await runner.runOnce();
  } catch (error) {
    warn(`[hirahr.outbox] Błąd podczas opróżniania outboxu zdarzeń (${describeOutboxError(error)}).`);
  }
}

// Strażnik „jeden poller outboxu na proces” we wspólnym obiekcie procesu (HMR, osobne kopie modułów w Next.js)
const processGlobal = globalThis as typeof globalThis & {
  __hirahrStopAbsenceOutboxPolling?: (() => void) | null;
};

/**
 * Uruchamia cykliczne ponawianie wysyłki oczekujących wierszy z `outbox_events` raz na proces,
 * gdy `config.outboxIntervalMs > 0`. Zwraca funkcję zatrzymującą pętlę.
 */
export function startAbsenceOutboxPolling(options: StartAbsenceOutboxPollingOptions = {}): () => void {
  if (processGlobal.__hirahrStopAbsenceOutboxPolling) {
    return processGlobal.__hirahrStopAbsenceOutboxPolling;
  }

  const intervalMs = options.intervalMs ?? config.outboxIntervalMs;
  if (intervalMs <= 0) {
    return () => {};
  }

  const runner = createAbsenceOutboxRunner(options);
  const onError =
    options.onError ??
    ((error: unknown) => {
      console.error(`[hirahr.outbox] Błąd cyklicznej wysyłki outboxu (${describeOutboxError(error)}).`);
    });

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(tick, intervalMs);
    timer.unref?.();
  };

  const tick = () => {
    if (stopped) return;
    void runner
      .runOnce()
      .catch((error: unknown) => {
        onError(error);
      })
      .finally(() => {
        scheduleNext();
      });
  };

  // Pierwszy przebieg od razu po starcie, kolejne po upływie intervalMs od zakończenia poprzedniego
  tick();

  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (processGlobal.__hirahrStopAbsenceOutboxPolling === stop) {
      processGlobal.__hirahrStopAbsenceOutboxPolling = null;
    }
  };

  processGlobal.__hirahrStopAbsenceOutboxPolling = stop;
  return stop;
}
