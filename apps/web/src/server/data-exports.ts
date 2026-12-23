import "server-only";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { withCompanyExport, type PrismaClient, type Tx } from "@hirahr/db";
import { CoreApiError, paginate, type CoreClient } from "@monorise-team/sdk";
import {
  createDataExports,
  type DataExportJob,
  type DataExports,
  type DataExportsCore,
  type ExportWriter,
} from "@monorise-team/sdk/exports";
import { config } from "./config";
import { getDataRequestsCoreClient, getMachineCoreClient } from "./core";
import {
  DataExportError,
  EXPORTED_MODELS,
  NOT_EXPORTED_MODELS,
  writeCompanyTables,
  type PeopleLookup,
} from "./data-export-tables";
import { getDb } from "./db";
import { ENCRYPTION_NOT_CONFIGURED_MESSAGE, parseKeyring, type FieldKeyring } from "./field-encryption";
import { getObject } from "./file-storage";

/**
 * Część HiraHR w eksporcie danych firmy (K-26, ADR-0120): stanowiska, kartoteki z odszyfrowanymi polami
 * wrażliwymi, umowy z odszyfrowanym wynagrodzeniem, urlopy, akta osobowe z odszyfrowanymi plikami, ewidencja
 * czasu pracy i dzienniki dostępu. Nową tabelę dopisz do `EXPORTED_MODELS` albo do `NOT_EXPORTED_MODELS`.
 */

export { DataExportError, EXPORTED_MODELS, NOT_EXPORTED_MODELS };

export interface CollectOptions {
  readonly db: PrismaClient;
  readonly core: Pick<CoreClient, "listProductDirectoryEmployees">;
  readonly readFile?: (storageKey: string, signal: AbortSignal) => Promise<Uint8Array>;
  readonly pageSize?: number;
}

export interface CreateDataExportsOptions {
  readonly db?: PrismaClient;
  readonly core?: CollectOptions["core"];
  readonly dataRequestsCore?: DataExportsCore;
  readonly readFile?: CollectOptions["readFile"];
  readonly pageSize?: number;
  readonly intervalMs?: number;
  readonly onError?: (error: unknown, job: DataExportJob | null) => void;
}

const DEFAULT_PAGE_SIZE = 500;

function safeErrorLabel(error: unknown): string {
  if (!error || typeof error !== "object") return "UnknownError";
  const record = error as { name?: unknown; status?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof record.name === "string" && record.name ? record.name : "Error";
  const status = typeof record.status === "number" ? record.status : record.$metadata?.httpStatusCode;
  return typeof status === "number" ? `${name} (HTTP ${status})` : name;
}

function createKeyringLoader(): () => FieldKeyring {
  let cached: FieldKeyring | undefined;
  return () => {
    if (cached) return cached;
    let parsed: FieldKeyring | null;
    try {
      parsed = parseKeyring(config.fieldEncryptionKeys);
    } catch {
      throw new DataExportError(ENCRYPTION_NOT_CONFIGURED_MESSAGE);
    }
    if (!parsed) {
      throw new DataExportError(ENCRYPTION_NOT_CONFIGURED_MESSAGE);
    }
    cached = parsed;
    return cached;
  };
}

/**
 * Imiona i nazwiska z Core (w tym zamaskowane nazwy osób z usuniętymi danymi, np. „Usunięta osoba #1”).
 * Gdy dostęp firmy do HiraHR już się skończył, Core ich nie poda, więc zostają same identyfikatory, które
 * łączą się z plikami `pracownicy` i `konta` z części Core.
 */
async function loadPeople(
  core: CollectOptions["core"],
  organizationId: string,
  signal: AbortSignal,
): Promise<PeopleLookup> {
  const byEmployee = new Map<string, string>();
  const byAccount = new Map<string, string>();
  try {
    for await (const person of paginate(core.listProductDirectoryEmployees, {
      path: { productKey: HIRAHR_PERMISSIONS.product },
      query: { organizationId, limit: 100 },
      signal,
    })) {
      const name = `${person.firstName} ${person.lastName}`.trim();
      byEmployee.set(person.id, name);
      if (person.accountId) byAccount.set(person.accountId, name);
    }
  } catch (error) {
    if (!(error instanceof CoreApiError) || (error.status !== 403 && error.status !== 404)) throw error;
  }
  return { byEmployee, byAccount };
}

/** Wiersze stronami, każda w krótkiej transakcji tylko do odczytu, żeby duża firma nie zajęła pamięci. */
async function* readPages<T>(
  read: (tx: Tx, after: T | undefined, take: number) => Promise<T[]>,
  db: PrismaClient,
  organizationId: string,
  pageSize: number,
  signal: AbortSignal,
): AsyncGenerator<T> {
  let after: T | undefined;
  do {
    signal.throwIfAborted();
    const page = await withCompanyExport(db, organizationId, (tx) => read(tx, after, pageSize));
    yield* page;
    after = page.length === pageSize ? page.at(-1) : undefined;
  } while (after);
}

/** Zapisuje wszystkie dane i odszyfrowane dokumenty jednej firmy do archiwum eksportu. */
export async function collectCompanyData(
  writer: ExportWriter,
  job: DataExportJob,
  signal: AbortSignal,
  {
    db,
    core,
    readFile = (storageKey, abortSignal) => getObject(storageKey, { abortSignal }),
    pageSize = DEFAULT_PAGE_SIZE,
  }: CollectOptions,
): Promise<void> {
  const { organizationId } = job;
  const people = await loadPeople(core, organizationId, signal);
  await writeCompanyTables(writer, {
    organizationId,
    people,
    signal,
    getKeyring: createKeyringLoader(),
    readFile,
    readPages: (read) => readPages(read, db, organizationId, pageSize, signal),
  });
}

function logExportError(error: unknown, job: DataExportJob | null): void {
  const target = job?.exportId ?? "(odbiór z Core)";
  if (error instanceof DataExportError) {
    console.warn(`[hirahr.data-exports] Eksport ${target} wróci później: ${error.message}`);
    return;
  }
  console.warn(`[hirahr.data-exports] Eksport ${target} wróci później (${safeErrorLabel(error)}).`);
}

export function createHiraHRDataExports(options: CreateDataExportsOptions = {}): DataExports {
  return createDataExports({
    core: options.dataRequestsCore ?? getDataRequestsCoreClient(),
    productKey: HIRAHR_PERMISSIONS.product,
    title: "HiraHR",
    collect: (writer, job, signal) =>
      collectCompanyData(writer, job, signal, {
        db: options.db ?? getDb(),
        core: options.core ?? getMachineCoreClient(),
        ...(options.readFile ? { readFile: options.readFile } : {}),
        ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
      }),
    intervalMs: options.intervalMs ?? config.dataExportsIntervalMs,
    onError: options.onError ?? logExportError,
  });
}

// Jedna pętla na proces, także przy osobnych kopiach modułów w Next.js i przeładowaniu w development.
const processGlobal = globalThis as typeof globalThis & { __hirahrDataExports?: DataExports };

/** Przygotowuje części eksportu zlecone przez Core, gdy `config.dataExportsIntervalMs > 0`. */
export function startDataExports(): void {
  if (processGlobal.__hirahrDataExports || config.dataExportsIntervalMs <= 0) return;
  processGlobal.__hirahrDataExports = createHiraHRDataExports();
  processGlobal.__hirahrDataExports.start();
}

/** Sprawdza zlecenia od razu, po zdarzeniu `organization.data_export.requested`. */
export function wakeDataExports(): void {
  processGlobal.__hirahrDataExports?.wake();
}
