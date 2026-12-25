import "server-only";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { isCompanyRemoved, markCompanyRemoved, withCompanyRemoval, type PrismaClient, type Tx } from "@hirahr/db";
import { createDataDeletions, type CoreClient, type DataDeletionJob, type DataDeletions } from "@monorise-team/sdk";
import { config } from "./config";
import { getDataRequestsCoreClient } from "./core";
import { getDb } from "./db";
import { buildOrganizationDocumentsPrefix } from "./document-helpers";
import { deleteObjectsByPrefix } from "./file-storage";

/**
 * Usunięcie danych firmy po końcu umowy (K-26, ADR-0120). Core zleca je 30 dni po zakończeniu umowy, a bez
 * potwierdzenia HiraHR nie usunie firmy u siebie. Usuwa też zatrzymane akta osobowe, umowy, zatwierdzone urlopy,
 * ewidencję czasu pracy i oba dzienniki dostępu (firma dostała je w eksporcie). Nową tabelę dopisz tutaj albo do
 * `KEPT_MODELS`; pilnuje tego test.
 */

const MAX_DELETE_PASSES = 5;

/** Tabele z danymi firmy w kolejności usuwania (najpierw wiersze zależne według kluczy obcych). */
const DELETE_BY_MODEL = {
  Session: (tx, where) => tx.session.deleteMany({ where }),
  OutboxEvent: (tx, where) => tx.outboxEvent.deleteMany({ where }),
  CoreEmployeeSync: (tx, where) => tx.coreEmployeeSync.deleteMany({ where }),
  EmploymentAnnouncement: (tx, where) => tx.employmentAnnouncement.deleteMany({ where }),
  DocumentOrganization: (tx, where) => tx.documentOrganization.deleteMany({ where }),
  DocumentAccessLog: (tx, where) => tx.documentAccessLog.deleteMany({ where }),
  EmployeeDocument: (tx, where) => tx.employeeDocument.deleteMany({ where }),
  SensitiveAccessLog: (tx, where) => tx.sensitiveAccessLog.deleteMany({ where }),
  EmployeeTimesheet: (tx, where) => tx.employeeTimesheet.deleteMany({ where }),
  LaborCostPublication: (tx, where) => tx.laborCostPublication.deleteMany({ where }),
  LaborCostSettings: (tx, where) => tx.laborCostSettings.deleteMany({ where }),
  EmployeeCostUnit: (tx, where) => tx.employeeCostUnit.deleteMany({ where }),
  EmployeeProjectMonth: (tx, where) => tx.employeeProjectMonth.deleteMany({ where }),
  KivotasksProject: (tx, where) => tx.kivotasksProject.deleteMany({ where }),
  LeaveRequest: (tx, where) => tx.leaveRequest.deleteMany({ where }),
  LeaveEntitlement: (tx, where) => tx.leaveEntitlement.deleteMany({ where }),
  EmploymentContract: (tx, where) => tx.employmentContract.deleteMany({ where }),
  EmployeeProfile: (tx, where) => tx.employeeProfile.deleteMany({ where }),
  Position: (tx, where) => tx.position.deleteMany({ where }),
  PersonRemovalFile: (tx, where) => tx.personRemovalFile.deleteMany({ where }),
  PersonRemoval: (tx, where) => tx.personRemoval.deleteMany({ where }),
} satisfies Record<string, (tx: Tx, where: { organizationId: string }) => Promise<{ count: number }>>;

export const DELETED_MODELS = Object.keys(DELETE_BY_MODEL);

/** Tabele, które zostają, z powodem. */
export const KEPT_MODELS: Readonly<Record<string, string>> = {
  CompanyRemoval: "znacznik usuniętej firmy, który zatrzymuje spóźnione zdarzenia",
  EventFeedCursor: "miejsce w kanale zdarzeń wspólne dla wszystkich firm",
  ProcessedEvent: "losowe identyfikatory zdarzeń bez firmy i osoby",
};

export interface DeleteCompanyOptions {
  readonly deleteFiles?: (prefix: string, signal?: AbortSignal) => Promise<void>;
}

export interface CreateDataDeletionsOptions {
  readonly db?: PrismaClient;
  readonly core?: Pick<CoreClient, "claimProductDataDeletion" | "completeProductDataRequest">;
  readonly deleteFiles?: DeleteCompanyOptions["deleteFiles"];
  readonly intervalMs?: number;
  readonly onError?: (error: unknown, job: DataDeletionJob | null) => void;
}

function safeErrorLabel(error: unknown): string {
  if (!error || typeof error !== "object") return "UnknownError";
  const record = error as { name?: unknown; status?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof record.name === "string" && record.name ? record.name : "Error";
  const status = typeof record.status === "number" ? record.status : record.$metadata?.httpStatusCode;
  return typeof status === "number" ? `${name} (HTTP ${status})` : name;
}

/**
 * Usuwa wszystkie pliki i wiersze jednej firmy. Najpierw wpisuje znacznik (odbiorca zdarzeń przestaje zapisywać),
 * potem usuwa obiekty w magazynie po prefiksie firmy, a na końcu wiersze tabela po tabeli, każdą w osobnej
 * transakcji. Powtarza pełny przebieg, aż nic nie zostanie usunięte (najwyżej 5 razy), bo zadania w tle mogły jeszcze
 * zapisać wiersz w trakcie usuwania. Niczego nie odszyfrowuje i nie dopisuje do dzienników dostępu.
 */
export async function deleteCompanyData(
  db: PrismaClient,
  { organizationId, requestId }: Pick<DataDeletionJob, "organizationId" | "requestId">,
  signal?: AbortSignal,
  options: DeleteCompanyOptions = {},
): Promise<void> {
  const deleteFiles = options.deleteFiles ?? deleteObjectsByPrefix;
  // Od tej chwili odbiorca zdarzeń nic już nie zapisze dla tej firmy
  await markCompanyRemoved(db, { organizationId, requestId });
  signal?.throwIfAborted();
  await deleteFiles(buildOrganizationDocumentsPrefix(organizationId), signal);
  for (let pass = 1; pass <= MAX_DELETE_PASSES; pass += 1) {
    let deletedInPass = 0;
    for (const deleteRows of Object.values(DELETE_BY_MODEL)) {
      signal?.throwIfAborted();
      const result = await withCompanyRemoval(db, organizationId, (tx) => deleteRows(tx, { organizationId }));
      deletedInPass += result.count;
    }
    if (deletedInPass === 0) return;
  }
  throw new Error("Nie udało się dokończyć usuwania wierszy firmy w pięciu przebiegach");
}

/**
 * Pomija zdarzenia firm, których dane usunięto. Blokada w `isCompanyRemoved` sprawia, że zdarzenie zapisuje się
 * w całości przed usunięciem albo wcale.
 */
export async function shouldSkipCompany(
  tx: { readonly $executeRaw?: Tx["$executeRaw"] | undefined; readonly $queryRaw?: Tx["$queryRaw"] | undefined },
  organizationId: string | null,
): Promise<boolean> {
  if (organizationId === null || !tx.$executeRaw || !tx.$queryRaw) return false; // bez firmy albo atrapa bazy w testach
  return isCompanyRemoved({ $executeRaw: tx.$executeRaw.bind(tx), $queryRaw: tx.$queryRaw.bind(tx) }, organizationId);
}

export function createHiraHRDataDeletions(options: CreateDataDeletionsOptions = {}): DataDeletions {
  return createDataDeletions({
    core: options.core ?? getDataRequestsCoreClient(),
    productKey: HIRAHR_PERMISSIONS.product,
    deleteCompany: (job, signal) =>
      deleteCompanyData(
        options.db ?? getDb(),
        job,
        signal,
        options.deleteFiles ? { deleteFiles: options.deleteFiles } : undefined,
      ),
    intervalMs: options.intervalMs ?? config.dataDeletionsIntervalMs,
    onError:
      options.onError ??
      ((error, job) => {
        console.warn(
          `[hirahr.data-deletions] Zlecenie ${job?.requestId ?? "(odbiór z Core)"} wróci później (${safeErrorLabel(error)}).`,
        );
      }),
  });
}

// Jedna pętla na proces, także przy osobnych kopiach modułów w Next.js i przeładowaniu w development.
const processGlobal = globalThis as typeof globalThis & { __hirahrDataDeletions?: DataDeletions };

/** Usuwa dane firm na zlecenie Core, gdy `config.dataDeletionsIntervalMs > 0`. */
export function startDataDeletions(): void {
  if (processGlobal.__hirahrDataDeletions || config.dataDeletionsIntervalMs <= 0) return;
  processGlobal.__hirahrDataDeletions = createHiraHRDataDeletions();
  processGlobal.__hirahrDataDeletions.start();
}

/** Sprawdza zlecenia od razu, po zdarzeniu `organization.data_deletion.requested`. */
export function wakeDataDeletions(): void {
  processGlobal.__hirahrDataDeletions?.wake();
}
