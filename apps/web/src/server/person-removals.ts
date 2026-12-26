import "server-only";
import { HIRAHR_PERMISSIONS, type PersonRemovalInfo } from "@hirahr/contracts";
import { applyPersonRemovalScope, type PrismaClient, type Tx } from "@hirahr/db";
import { createPersonRemovals, type PersonRemoval, type PersonRemovals } from "@monorise-team/sdk";
import { ApiFailure } from "./api";
import { config } from "./config";
import { getDataRequestsCoreClient } from "./core";
import { getDb } from "./db";
import { deleteObject } from "./file-storage";
import { reportStorageChange } from "./storage-limit";

/**
 * Usunięcie danych osoby (K-26, ADR-0120). Core zleca usunięcie, a HiraHR od razu usuwa kontakty prywatne, numer
 * konta, numer dokumentu tożsamości, notatki, niezatwierdzone urlopy, dokumenty dodatkowe i czas na projektach. Akta
 * osobowe A-E, umowy, zatwierdzone urlopy i miesiące czasu pracy zostają tylko do odczytu do końca okresu
 * przechowywania, potem znikają razem z plikami.
 */

const RETENTION_YEARS = 10;
const RETENTION_REASON = "EMPLOYEE_FILES";
const REMOVED_FILES_BATCH_SIZE = 100;
export const PERSON_REMOVED_MESSAGE = "Dane tej osoby usunięto. Akta można tylko przeglądać.";

type RawTx = Pick<Tx, "$executeRaw" | "$queryRaw">;

export interface RawQueryLike {
  readonly $queryRaw?: (<T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>) | undefined;
}

export type PersonRemovalStatus = "ACTIVE" | "RETAINED" | "PURGED";

export interface RemovedPerson {
  readonly requestId: string;
  readonly organizationId: string;
  readonly employeeId: string;
  /** Dawne konto osoby; `null`, gdy go nie miała. */
  readonly accountId: string | null;
}

export interface DeleteRemovedFilesOptions {
  readonly db?: PrismaClient;
  readonly deleteFile?: (storageKey: string) => Promise<void>;
  readonly onStorageChanged?: (organizationId: string) => void;
  readonly batchSize?: number;
  readonly warn?: (message: string) => void;
}

export interface PersonRemovalStoreOptions {
  readonly deleteFile?: (storageKey: string) => Promise<void>;
  readonly onStorageChanged?: (organizationId: string) => void;
  readonly batchSize?: number;
  readonly warn?: (message: string) => void;
}

function eventDayInPoland(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function safeErrorLabel(error: unknown): string {
  if (!error || typeof error !== "object") return "UnknownError";
  const record = error as { name?: unknown; status?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof record.name === "string" && record.name ? record.name : "Error";
  const status = typeof record.status === "number" ? record.status : record.$metadata?.httpStatusCode;
  return typeof status === "number" ? `${name} (HTTP ${status})` : name;
}

/**
 * Termin przechowywania akt w formacie RRRR-MM-DD albo `null`, gdy nie ma czego zatrzymywać albo termin już minął.
 * Rok R to najpóźniejszy rok z min(koniec umowy, dzień zdarzenia) po wszystkich umowach, a bez umów rok zdarzenia.
 */
export function computeRemovalRetentionUntil(
  latestContractYear: number | null,
  hasRetainedRecords: boolean,
  eventDay: string,
): string | null {
  if (!hasRetainedRecords) return null;
  const year = latestContractYear ?? Number(eventDay.slice(0, 4));
  const until = `${year + RETENTION_YEARS}-12-31`;
  return until < eventDay ? null : until;
}

/** Stan zlecenia usunięcia danych osoby. Bez `$queryRaw` (atrapy w testach bez bazy) zwraca `ACTIVE`. */
export async function getPersonRemovalStatus(
  tx: RawQueryLike,
  organizationId: string,
  employeeId: string,
): Promise<PersonRemovalStatus> {
  if (!tx.$queryRaw) return "ACTIVE";
  const rows = await tx.$queryRaw<{ retainedUntil: Date | null }[]>`
    SELECT "retained_until" AS "retainedUntil"
    FROM "public"."person_removals"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  const row = rows[0];
  if (!row) return "ACTIVE";
  return row.retainedUntil === null ? "PURGED" : "RETAINED";
}

/** Czy dla osoby istnieje zlecenie usunięcia danych (zatrzymane albo już całkowicie usunięte). */
export async function isPersonRemoved(tx: RawQueryLike, organizationId: string, employeeId: string): Promise<boolean> {
  return (await getPersonRemovalStatus(tx, organizationId, employeeId)) !== "ACTIVE";
}

/** Mapa `employeeId -> YYYY-MM-DD` (dzień usunięcia danych osoby w Polsce, ADR-0120). */
export async function loadPersonRemovalDates(tx: Tx, organizationId: string): Promise<Map<string, string>> {
  const rows = await tx.personRemoval.findMany({
    where: { organizationId },
    select: { employeeId: true, createdAt: true },
  });
  return new Map(rows.map((row) => [row.employeeId, eventDayInPoland(row.createdAt)]));
}

function toRemovalInfo(row: { createdAt: Date; retainedUntil: Date }): PersonRemovalInfo {
  return { removedAt: row.createdAt.toISOString(), retainedUntil: row.retainedUntil.toISOString().slice(0, 10) };
}

/** Zatrzymane akta osoby; `PURGED`, gdy nic już nie zostało, a `null`, gdy danych osoby nie usuwano. */
export async function findPersonRemoval(
  organizationId: string,
  employeeId: string,
): Promise<PersonRemovalInfo | "PURGED" | null> {
  const row = await getDb().personRemoval.findUnique({
    where: { organizationId_employeeId: { organizationId, employeeId } },
    select: { createdAt: true, retainedUntil: true },
  });
  if (!row) return null;
  return row.retainedUntil ? toRemovalInfo({ ...row, retainedUntil: row.retainedUntil }) : "PURGED";
}

/** Osoby z firmy, których dane usunięto: z zatrzymanymi aktami albo `null`, gdy nic już nie zostało. */
export async function listPersonRemovals(organizationId: string): Promise<Map<string, PersonRemovalInfo | null>> {
  const rows = await getDb().personRemoval.findMany({
    where: { organizationId },
    select: { employeeId: true, createdAt: true, retainedUntil: true },
  });
  return new Map(
    rows.map(({ employeeId, createdAt, retainedUntil }) => [
      employeeId,
      retainedUntil ? toRemovalInfo({ createdAt, retainedUntil }) : null,
    ]),
  );
}

/**
 * Zapis danych osoby bierze blokadę wspólną, a usuwanie jej danych wyłączną (do końca transakcji). Bez tego umowa
 * zapisywana w chwili usuwania mogłaby zostać w bazie z notatką albo bez terminu przechowywania.
 */
export async function lockPersonForWrite(
  tx: { $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number> },
  organizationId: string,
  employeeId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${personLockKey(organizationId, employeeId)}, 0))`;
}

async function lockPersonForRemoval(tx: RawTx, organizationId: string, employeeId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${personLockKey(organizationId, employeeId)}, 0))`;
}

function personLockKey(organizationId: string, employeeId: string): string {
  return `hirahr:person:${organizationId}:${employeeId}`;
}

/** Początek każdego zapisu danych osoby w transakcji: czeka na trwające usuwanie i rzuca 409, gdy dane już usunięto. */
export async function assertPersonWritable(tx: RawTx, organizationId: string, employeeId: string): Promise<void> {
  await lockPersonForWrite(tx, organizationId, employeeId);
  await assertPersonNotRemoved(tx, organizationId, employeeId);
}

/** Rzuca 409, gdy dane osoby usunięto i jej akta są tylko do odczytu. W transakcji zapisu: `assertPersonWritable`. */
export async function assertPersonNotRemoved(
  db: RawQueryLike,
  organizationId: string,
  employeeId: string,
): Promise<void> {
  if (await isPersonRemoved(db, organizationId, employeeId)) {
    throw new ApiFailure(409, "CONFLICT", PERSON_REMOVED_MESSAGE);
  }
}

async function enqueueDocuments(
  tx: RawTx,
  requestId: string,
  organizationId: string,
  employeeId: string,
  onlyOther: boolean,
): Promise<void> {
  if (onlyOther) {
    await tx.$executeRaw`
      INSERT INTO "public"."person_removal_files" ("storage_key", "request_id", "organization_id")
      SELECT "storage_key", ${requestId}::uuid, "organization_id"
      FROM "public"."employee_documents"
      WHERE "organization_id" = ${organizationId}::uuid
        AND "employee_id" = ${employeeId}::uuid
        AND "category" = 'OTHER'
      ON CONFLICT ("storage_key") DO NOTHING`;
    return;
  }
  await tx.$executeRaw`
    INSERT INTO "public"."person_removal_files" ("storage_key", "request_id", "organization_id")
    SELECT "storage_key", ${requestId}::uuid, "organization_id"
    FROM "public"."employee_documents"
    WHERE "organization_id" = ${organizationId}::uuid
      AND "employee_id" = ${employeeId}::uuid
    ON CONFLICT ("storage_key") DO NOTHING`;
}

/** Usuwa wszystkie zatrzymane dane osoby i wpisuje pozostałe pliki do kolejki. Wymaga pustego `retained_until`. */
async function deleteRetainedRecords(
  tx: RawTx,
  requestId: string,
  organizationId: string,
  employeeId: string,
): Promise<void> {
  await enqueueDocuments(tx, requestId, organizationId, employeeId, false);
  await tx.$executeRaw`DELETE FROM "public"."employee_documents"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."employment_contracts"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."employee_profiles"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."leave_requests"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."leave_entitlements"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."employee_timesheets"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."sensitive_access_log"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."document_access_log"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
}

/** Czyści kontakty prywatne, numer konta, numer dokumentu tożsamości i notatki na rekordach, które zostają. */
async function clearRecordTexts(tx: RawTx, organizationId: string, employeeId: string): Promise<void> {
  await tx.$executeRaw`UPDATE "public"."employee_profiles"
    SET "personal_email" = NULL,
        "personal_phone" = NULL,
        "mailing_address" = NULL,
        "emergency_contact" = NULL,
        "bank_account_encrypted" = NULL,
        "id_document_encrypted" = NULL
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`UPDATE "public"."employment_contracts"
    SET "notes" = NULL
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
      AND "notes" IS NOT NULL`;
  await tx.$executeRaw`UPDATE "public"."leave_entitlements"
    SET "notes" = NULL
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
      AND "notes" IS NOT NULL`;
  await tx.$executeRaw`UPDATE "public"."leave_requests"
    SET "note" = NULL, "decision_note" = NULL
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
      AND ("note" IS NOT NULL OR "decision_note" IS NOT NULL)`;
  await tx.$executeRaw`UPDATE "public"."employee_documents"
    SET "notes" = NULL
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
      AND "notes" IS NOT NULL`;
}

/**
 * Usuwa dane osoby w transakcji odbioru zdarzenia i zapisuje zlecenie. Core dowie się o wyniku z pętli w tle
 * (`startPersonRemovals`), dopiero gdy z kolejki znikną pliki. Powtórzone zlecenie nic nie zmienia.
 */
export async function removePersonInTx(tx: RawTx, person: RemovedPerson, now: Date = new Date()): Promise<void> {
  const { requestId, organizationId, employeeId, accountId } = person;
  await lockPersonForRemoval(tx, organizationId, employeeId);
  const added = await tx.$executeRaw`
    INSERT INTO "public"."person_removals" ("request_id", "organization_id", "employee_id")
    VALUES (${requestId}::uuid, ${organizationId}::uuid, ${employeeId}::uuid)
    ON CONFLICT DO NOTHING`;
  if (added === 0) return;

  if (accountId !== null) {
    await tx.$executeRaw`DELETE FROM "auth"."sessions" WHERE "account_id" = ${accountId}::uuid`;
  }

  await applyPersonRemovalScope(tx, organizationId, employeeId);

  // Najpierw usuwamy dane bez obowiązku przechowywania, póki retained_until jest puste.
  await tx.$executeRaw`DELETE FROM "public"."leave_requests"
    WHERE "organization_id" = ${organizationId}::uuid
      AND "employee_id" = ${employeeId}::uuid
      AND "status" IN ('PENDING', 'REJECTED', 'CANCELLED')`;

  await enqueueDocuments(tx, requestId, organizationId, employeeId, true);
  await tx.$executeRaw`DELETE FROM "public"."document_access_log"
    WHERE "organization_id" = ${organizationId}::uuid
      AND "employee_id" = ${employeeId}::uuid
      AND (
        "category" = 'OTHER'
        OR "document_id" IN (
          SELECT "id" FROM "public"."employee_documents"
          WHERE "organization_id" = ${organizationId}::uuid
            AND "employee_id" = ${employeeId}::uuid
            AND "category" = 'OTHER'
        )
      )`;
  await tx.$executeRaw`DELETE FROM "public"."employee_documents"
    WHERE "organization_id" = ${organizationId}::uuid
      AND "employee_id" = ${employeeId}::uuid
      AND "category" = 'OTHER'`;
  await tx.$executeRaw`DELETE FROM "public"."core_employee_sync"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."employment_announcements"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  // Koszty pracy (ADR-0128): czas osoby na projektach i wybrana dla niej jednostka kosztów
  await tx.$executeRaw`DELETE FROM "public"."employee_project_months"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;
  await tx.$executeRaw`DELETE FROM "public"."employee_cost_units"
    WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid`;

  const eventDay = eventDayInPoland(now);
  const [retentionRow] = await tx.$queryRaw<
    {
      hasContracts: boolean;
      hasDocuments: boolean;
      hasTimesheets: boolean;
      hasLeaves: boolean;
      latestContractYear: number | null;
    }[]
  >`
    SELECT
      EXISTS (
        SELECT 1 FROM "public"."employment_contracts"
        WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
      ) AS "hasContracts",
      EXISTS (
        SELECT 1 FROM "public"."employee_documents"
        WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
          AND "category" <> 'OTHER'
      ) AS "hasDocuments",
      EXISTS (
        SELECT 1 FROM "public"."employee_timesheets"
        WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
          AND "state" = 'APPROVED'
      ) AS "hasTimesheets",
      EXISTS (
        SELECT 1 FROM "public"."leave_requests"
        WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
          AND "status" = 'APPROVED'
      ) AS "hasLeaves",
      (
        SELECT extract(year FROM max(LEAST(COALESCE("end_date", ${eventDay}::date), ${eventDay}::date)))::int
        FROM "public"."employment_contracts"
        WHERE "organization_id" = ${organizationId}::uuid AND "employee_id" = ${employeeId}::uuid
      ) AS "latestContractYear"`;

  const hasRetained = Boolean(
    retentionRow &&
    (retentionRow.hasContracts || retentionRow.hasDocuments || retentionRow.hasTimesheets || retentionRow.hasLeaves),
  );
  const retainedUntil = computeRemovalRetentionUntil(retentionRow?.latestContractYear ?? null, hasRetained, eventDay);
  if (retainedUntil === null) {
    await deleteRetainedRecords(tx, requestId, organizationId, employeeId);
    return;
  }

  await clearRecordTexts(tx, organizationId, employeeId);
  await tx.$executeRaw`UPDATE "public"."person_removals"
    SET "retained_until" = ${retainedUntil}::date
    WHERE "request_id" = ${requestId}::uuid`;
}

/**
 * Usuwa porcjami pliki z kolejki `person_removal_files`. Błąd jednego pliku nie zatrzymuje pozostałych i nie rzuca
 * wyjątku na zewnątrz; w ostrzeżeniu nie pojawiają się klucze plików ani dane osób. Po usunięciu zgłasza zmianę
 * zużycia miejsca raz na firmę.
 */
export async function deleteRemovedFiles(options: DeleteRemovedFilesOptions = {}): Promise<void> {
  const db = options.db ?? getDb();
  const deleteFile = options.deleteFile ?? deleteObject;
  const onStorageChanged = options.onStorageChanged ?? reportStorageChange;
  const batchSize = options.batchSize ?? REMOVED_FILES_BATCH_SIZE;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const changedOrganizations = new Set<string>();

  try {
    let afterKey: string | undefined;
    while (true) {
      const batch = await db.personRemovalFile.findMany({
        ...(afterKey !== undefined ? { where: { storageKey: { gt: afterKey } } } : {}),
        orderBy: { storageKey: "asc" },
        take: batchSize,
      });
      if (batch.length === 0) break;

      for (const file of batch) {
        try {
          await deleteFile(file.storageKey);
          await db.personRemovalFile.deleteMany({ where: { storageKey: file.storageKey } });
          changedOrganizations.add(file.organizationId);
        } catch (error) {
          warn(
            `[hirahr.person-removals] Nie udało się usunąć pliku dla zlecenia ${file.requestId} (${safeErrorLabel(error)}).`,
          );
        }
      }

      if (batch.length < batchSize) break;
      afterKey = batch[batch.length - 1]!.storageKey;
    }
  } catch (error) {
    warn(`[hirahr.person-removals] Błąd obsługi kolejki plików do usunięcia (${safeErrorLabel(error)}).`);
  }

  for (const organizationId of changedOrganizations) {
    try {
      onStorageChanged(organizationId);
    } catch (error) {
      warn(`[hirahr.person-removals] Nie udało się zgłosić zmiany miejsca firmy (${safeErrorLabel(error)}).`);
    }
  }
}

/** Zlecenia usunięcia danych w bazie HiraHR dla `createPersonRemovals`. */
export function createPersonRemovalStore(db: PrismaClient, options: PersonRemovalStoreOptions = {}) {
  const list = async (where: NonNullable<Parameters<PrismaClient["personRemoval"]["findMany"]>[0]>["where"]) => {
    const rows = await db.personRemoval.findMany({ where, orderBy: { requestId: "asc" } });
    return rows.map(({ requestId, organizationId, employeeId, retainedUntil }): PersonRemoval => ({
      requestId,
      organizationId,
      employeeId,
      retention: retainedUntil && {
        reason: RETENTION_REASON,
        until: retainedUntil.toISOString().slice(0, 10),
      },
    }));
  };

  return {
    listExpired: (today: string) => list({ retainedUntil: { lt: new Date(today) } }),
    listUnconfirmed: async () => {
      await deleteRemovedFiles({ db, ...options });
      return list({ confirmedAt: null, files: { none: {} } });
    },
    purge: ({ requestId, organizationId, employeeId }: PersonRemoval) =>
      db.$transaction(async (tx) => {
        await lockPersonForRemoval(tx, organizationId, employeeId);
        const updated = await tx.personRemoval.updateMany({
          where: { requestId, retainedUntil: { not: null } },
          data: { retainedUntil: null, confirmedAt: null },
        });
        if (updated.count === 0) return;
        await applyPersonRemovalScope(tx, organizationId, employeeId);
        await deleteRetainedRecords(tx, requestId, organizationId, employeeId);
      }),
    markConfirmed: async ({ requestId, retention }: PersonRemoval) => {
      await db.personRemoval.updateMany({
        where: { requestId, retainedUntil: retention ? new Date(retention.until) : null },
        data: { confirmedAt: new Date() },
      });
    },
  };
}

export function createHiraHRPersonRemovals(
  options: { now?: () => number; db?: PrismaClient; store?: PersonRemovalStoreOptions } = {},
): PersonRemovals {
  return createPersonRemovals({
    core: { completeProductDataRequest: (request) => getDataRequestsCoreClient().completeProductDataRequest(request) },
    productKey: HIRAHR_PERMISSIONS.product,
    store: createPersonRemovalStore(options.db ?? getDb(), options.store),
    intervalMs: config.personRemovalsIntervalMs,
    ...(options.now ? { now: options.now } : {}),
    onError: (error, removal) => {
      console.warn(
        `[hirahr.person-removals] Zlecenie ${removal?.requestId ?? "(odczyt z bazy)"} wróci później (${safeErrorLabel(error)}).`,
      );
    },
  });
}

// Jedna pętla na proces, także przy osobnych kopiach modułów w Next.js i przeładowaniu w development.
const processGlobal = globalThis as typeof globalThis & { __hirahrStopPersonRemovals?: (() => void) | null };

/** Potwierdza zlecenia w Core i usuwa akta po terminie, gdy `config.personRemovalsIntervalMs > 0`. */
export function startPersonRemovals(): void {
  if (processGlobal.__hirahrStopPersonRemovals || config.personRemovalsIntervalMs <= 0) return;
  processGlobal.__hirahrStopPersonRemovals = createHiraHRPersonRemovals().start();
}
