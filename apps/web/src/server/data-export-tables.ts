import "server-only";
import {
  EmployeeTimesheetDay,
  Salary,
  TimesheetTotals,
  type DocumentCategory,
  type SalaryPeriod,
  type SensitiveField,
} from "@hirahr/contracts";
import type {
  DocumentAccessLogModel,
  EmployeeCostUnitModel,
  EmployeeDocumentModel,
  EmployeeProfileModel,
  EmployeeProjectMonthModel,
  EmployeeTimesheetModel,
  EmploymentContractModel,
  KivotasksProjectModel,
  LaborCostPublicationModel,
  LaborCostSettingsModel,
  LeaveEntitlementModel,
  LeaveRequestModel,
  PositionModel,
  SensitiveAccessLogModel,
  Tx,
} from "@hirahr/db";
import type { ExportColumn, ExportWriter } from "@monorise-team/sdk/exports";
import { z } from "zod";
import { DOCUMENT_CATEGORY_SHORT_LABELS } from "@/app/app/documents-ui";
import { LEAVE_STATUS_LABELS } from "@/app/app/leave-ui";
import { CONTRACT_TYPE_LABELS, SENSITIVE_FIELD_LABELS } from "@/app/app/people-ui";
import { LEAVE_TYPE_LABELS } from "@/lib/leave-format";
import { ApiFailure } from "./api";
import { computeSha256Hex, sanitizeDocumentFileName } from "./document-helpers";
import { documentRecordId } from "./documents-service";
import { decryptBytesWith, decryptWith, type FieldContext, type FieldKeyring } from "./field-encryption";
import { StoredProjectMinutes } from "./labor-cost-events";
import { toIsoDate } from "./people-service";

/**
 * Tabele i formatowanie dla eksportu danych firmy HiraHR (K-26, ADR-0120).
 * Każdą nową tabelę w bazie dopisz tutaj do `EXPORTED_MODELS` albo do `NOT_EXPORTED_MODELS`; pilnuje tego test.
 */

export const EXPORTED_MODELS = [
  "Position",
  "EmployeeProfile",
  "EmploymentContract",
  "SensitiveAccessLog",
  "LeaveEntitlement",
  "LeaveRequest",
  "EmployeeDocument",
  "DocumentAccessLog",
  "EmployeeTimesheet",
  "LaborCostSettings",
  "EmployeeCostUnit",
  "KivotasksProject",
  "EmployeeProjectMonth",
  "LaborCostPublication",
] as const;

/** Tabele, których celowo nie ma w eksporcie, z powodem. */
export const NOT_EXPORTED_MODELS: Readonly<Record<string, string>> = {
  Session: "sesje i zaszyfrowane tokeny",
  EventFeedCursor: "stan techniczny odbioru zdarzeń",
  ProcessedEvent: "stan techniczny odbioru zdarzeń",
  CoreEmployeeSync: "kolejka techniczna synchronizacji kadr z Core",
  EmploymentAnnouncement: "stan techniczny ogłaszania początku i końca zatrudnienia do Core (wynika z umów)",
  DocumentOrganization: "lista techniczna firm do przeliczania zużycia miejsca na pliki",
  PersonRemoval: "stan zleceń usunięcia danych, które eksportuje Core",
  PersonRemovalFile: "kolejka techniczna plików do usunięcia z magazynu po usunięciu danych osoby",
  CompanyRemoval: "znacznik firmy, której dane już usunięto",
  OutboxEvent: "kolejka techniczna zdarzeń wysyłanych do Core",
};

const SALARY_PERIOD_LABELS: Readonly<Record<SalaryPeriod, string>> = {
  MONTH: "Miesięcznie",
  HOUR: "Za godzinę",
};

const SENSITIVE_ACCESS_ACTION_LABELS: Readonly<Record<SensitiveAccessLogModel["action"], string>> = {
  READ: "Odczyt",
  UPDATE: "Zmiana",
};

const DOCUMENT_LOG_ACTION_LABELS: Readonly<Record<DocumentAccessLogModel["action"], string>> = {
  UPLOAD: "Dodanie",
  DOWNLOAD: "Pobranie",
  UPDATE: "Zmiana",
  DELETE: "Usunięcie",
};

const TIMESHEET_STATE_LABELS: Readonly<Record<EmployeeTimesheetModel["state"], string>> = {
  APPROVED: "Zatwierdzony",
  REOPENED: "Otwarty ponownie",
};

const DOCUMENT_CATEGORY_FOLDERS: Readonly<Record<DocumentCategory, string>> = {
  A: "A",
  B: "B",
  C: "C",
  D: "D",
  E: "E",
  OTHER: "dodatkowe",
};

const StoredTimesheetDays = z.array(EmployeeTimesheetDay.omit({ absenceType: true }));

/** Narzut w punktach bazowych jako procent, np. `2048` to `20.48`. */
const surchargePercent = (basisPoints: number | null) => (basisPoints === null ? null : basisPoints / 100);

const ARCHIVE_SEGMENT_MAX_LENGTH = 150;
const PERSON_SLUG_MAX_LENGTH = 60;
const INVALID_ARCHIVE_CHARS = /[\\:*?"<>|]/;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;

/**
 * Bezpieczny błąd eksportu: jego treść nigdy nie zawiera odszyfrowanych wartości, szyfrogramów,
 * identyfikatorów kluczy, kluczy magazynu ani nazw plików, dlatego może trafić do logu i do komunikatu błędu.
 */
export class DataExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataExportError";
  }
}

export interface PeopleLookup {
  readonly byEmployee: ReadonlyMap<string, string>;
  readonly byAccount: ReadonlyMap<string, string>;
}

export interface TableExportContext {
  readonly organizationId: string;
  readonly people: PeopleLookup;
  readonly signal: AbortSignal;
  readonly getKeyring: () => FieldKeyring;
  readonly readFile: (storageKey: string, signal: AbortSignal) => Promise<Uint8Array>;
  readonly readPages: <T>(read: (tx: Tx, after: T | undefined, take: number) => Promise<T[]>) => AsyncGenerator<T>;
}

interface ContractWithPosition extends EmploymentContractModel {
  position: { name: string } | null;
}

interface DecryptedProfileRow {
  readonly row: EmployeeProfileModel;
  readonly pesel: string | null;
  readonly bankAccount: string | null;
  readonly idDocumentNumber: string | null;
}

interface DecryptedContractRow {
  readonly row: ContractWithPosition;
  readonly salary: Salary | null;
}

interface ExportedDocumentRow {
  readonly row: EmployeeDocumentModel;
  readonly fileIncluded: boolean;
  readonly archivePath: string | null;
}

function decryptProfileField(
  getKeyring: () => FieldKeyring,
  stored: string | null,
  context: FieldContext,
  employeeId: string,
): string | null {
  if (stored === null) return null;
  const ring = getKeyring();
  try {
    return decryptWith(ring, stored, context);
  } catch {
    throw new DataExportError(`Nie udało się odszyfrować pola w tabeli employee_profiles (wiersz ${employeeId})`);
  }
}

function decryptContractSalary(
  getKeyring: () => FieldKeyring,
  stored: string | null,
  context: FieldContext,
  contractId: string,
): Salary | null {
  if (stored === null) return null;
  const ring = getKeyring();
  try {
    return Salary.parse(JSON.parse(decryptWith(ring, stored, context)));
  } catch {
    throw new DataExportError(`Nie udało się odszyfrować pola w tabeli employment_contracts (wiersz ${contractId})`);
  }
}

function decryptDocumentFile(
  getKeyring: () => FieldKeyring,
  encryptedBytes: Uint8Array,
  expectedSha256: string,
  context: FieldContext,
  documentId: string,
): Uint8Array {
  const ring = getKeyring();
  let plain: Uint8Array;
  try {
    plain = decryptBytesWith(ring, encryptedBytes, context);
  } catch {
    throw new DataExportError(`Nie udało się odszyfrować pliku w tabeli employee_documents (wiersz ${documentId})`);
  }
  if (computeSha256Hex(plain) !== expectedSha256) {
    throw new DataExportError(`Nie udało się odszyfrować pliku w tabeli employee_documents (wiersz ${documentId})`);
  }
  return plain;
}

function formatAddressJson(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const street = typeof record.street === "string" ? record.street.trim() : "";
  const postalCode = typeof record.postalCode === "string" ? record.postalCode.trim() : "";
  const city = typeof record.city === "string" ? record.city.trim() : "";
  const country = typeof record.country === "string" ? record.country.trim() : "";
  const cityLine = [postalCode, city].filter(Boolean).join(" ");
  const parts = [street, cityLine, country && country !== "Polska" ? country : ""].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}

function formatEmergencyContactJson(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const relation = typeof record.relation === "string" ? record.relation.trim() : "";
  const phone = typeof record.phone === "string" ? record.phone.trim() : "";
  const parts = [name, relation, phone].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}

function slugifyPersonName(name: string | undefined): string {
  if (!name) return "osoba";
  const slug = name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ł/g, "l")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PERSON_SLUG_MAX_LENGTH)
    .replace(/-+$/g, "");
  return slug || "osoba";
}

function splitFileExtension(fileName: string): { stem: string; ext: string } {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) return { stem: fileName, ext: "" };
  return { stem: fileName.slice(0, dot), ext: fileName.slice(dot) };
}

function normalizeArchiveFileName(rawName: string): string {
  const clean = sanitizeDocumentFileName(rawName).normalize("NFC");
  let replaced = "";
  for (let index = 0; index < clean.length; index += 1) {
    const code = clean.charCodeAt(index);
    const char = clean[index] ?? "";
    replaced += code <= 0x1f || code === 0x7f || INVALID_ARCHIVE_CHARS.test(char) ? "_" : char;
  }
  let segment = replaced.replace(TRAILING_DOTS_AND_SPACES, "");
  if (!segment) segment = "plik";
  if (WINDOWS_RESERVED_NAME.test(segment)) {
    segment = `_${segment}`;
  }
  if (segment.length <= ARCHIVE_SEGMENT_MAX_LENGTH) return segment;
  const { stem, ext } = splitFileExtension(segment);
  if (ext.length === 0 || ext.length >= ARCHIVE_SEGMENT_MAX_LENGTH) {
    return segment.slice(0, ARCHIVE_SEGMENT_MAX_LENGTH).replace(TRAILING_DOTS_AND_SPACES, "") || "_";
  }
  return `${stem.slice(0, ARCHIVE_SEGMENT_MAX_LENGTH - ext.length)}${ext}`;
}

function allocateDocumentArchivePath(
  row: Pick<EmployeeDocumentModel, "id" | "employeeId" | "category" | "fileName">,
  personName: string | undefined,
  usedPaths: Set<string>,
): string {
  const folder = `dokumenty/${DOCUMENT_CATEGORY_FOLDERS[row.category]}/${slugifyPersonName(personName)}-${row.employeeId.slice(0, 8)}`;
  const fileName = normalizeArchiveFileName(row.fileName);
  const direct = `${folder}/${fileName}`;
  if (!usedPaths.has(direct.toLowerCase())) {
    usedPaths.add(direct.toLowerCase());
    return direct;
  }
  const { stem, ext } = splitFileExtension(fileName);
  const suffix = `-${row.id.slice(0, 8)}`;
  const maxStemLength = Math.max(1, ARCHIVE_SEGMENT_MAX_LENGTH - ext.length - suffix.length);
  let candidate = `${folder}/${stem.slice(0, maxStemLength)}${suffix}${ext}`;
  let index = 2;
  while (usedPaths.has(candidate.toLowerCase())) {
    const numberedSuffix = `${suffix}-${index}`;
    const maxLen = Math.max(1, ARCHIVE_SEGMENT_MAX_LENGTH - ext.length - numberedSuffix.length);
    candidate = `${folder}/${stem.slice(0, maxLen)}${numberedSuffix}${ext}`;
    index += 1;
  }
  usedPaths.add(candidate.toLowerCase());
  return candidate;
}

function formatSensitiveFields(fields: readonly string[]): string {
  return fields.map((field) => SENSITIVE_FIELD_LABELS[field as SensitiveField] ?? field).join(", ");
}

async function* mapRows<T, U>(rows: AsyncIterable<T>, map: (row: T) => readonly U[]): AsyncGenerator<U> {
  for await (const row of rows) yield* map(row);
}

/** Zapisuje wszystkie tabele i odszyfrowane pliki dokumentów HiraHR jednej firmy. */
export async function writeCompanyTables(writer: ExportWriter, ctx: TableExportContext): Promise<void> {
  const { organizationId, people, signal, getKeyring, readFile, readPages } = ctx;
  const personColumns: readonly ExportColumn<{ employeeId: string }>[] = [
    { key: "employee", label: "Osoba", value: (row) => people.byEmployee.get(row.employeeId) },
    { key: "employeeId", label: "Identyfikator osoby", value: (row) => row.employeeId },
  ];
  const accountName = (accountId: string | null) => (accountId ? people.byAccount.get(accountId) : null);

  await writer.addTable<PositionModel>({
    name: "stanowiska",
    description: "Katalog stanowisk pracy w firmie",
    columns: [
      { key: "id", label: "Identyfikator", value: (row) => row.id },
      { key: "name", label: "Nazwa", value: (row) => row.name },
      { key: "description", label: "Opis", value: (row) => row.description },
      { key: "archivedAt", label: "Data archiwizacji", value: (row) => row.archivedAt },
      { key: "createdAt", label: "Data dodania", value: (row) => row.createdAt },
      { key: "updatedAt", label: "Ostatnia zmiana", value: (row) => row.updatedAt },
    ],
    rows: readPages<PositionModel>((tx, after, take) =>
      tx.position.findMany({
        where: { organizationId, ...(after && { id: { gt: after.id } }) },
        orderBy: { id: "asc" },
        take,
      }),
    ),
  });

  await writer.addTable<DecryptedProfileRow>({
    name: "dane-pracownikow",
    description:
      "Kartoteki pracowników z danymi kontaktowymi i wrażliwymi (PESEL, rachunek bankowy, dokument tożsamości). Plik zawiera dane wrażliwe, przechowuj go bezpiecznie. W Excelu wczytaj PESEL i numer rachunku jako tekst, inaczej Excel skróci te numery.",
    columns: [
      { key: "employee", label: "Osoba", value: ({ row }) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: ({ row }) => row.employeeId },
      { key: "dateOfBirth", label: "Data urodzenia", value: ({ row }) => toIsoDate(row.dateOfBirth) },
      { key: "personalEmail", label: "Prywatny e-mail", value: ({ row }) => row.personalEmail },
      { key: "personalPhone", label: "Prywatny telefon", value: ({ row }) => row.personalPhone },
      { key: "homeAddress", label: "Adres zamieszkania", value: ({ row }) => formatAddressJson(row.homeAddress) },
      {
        key: "mailingAddress",
        label: "Adres do korespondencji",
        value: ({ row }) => formatAddressJson(row.mailingAddress),
      },
      {
        key: "emergencyContact",
        label: "Kontakt w nagłych wypadkach",
        value: ({ row }) => formatEmergencyContactJson(row.emergencyContact),
      },
      { key: "pesel", label: "PESEL", value: ({ pesel }) => pesel },
      { key: "bankAccount", label: "Numer rachunku", value: ({ bankAccount }) => bankAccount },
      {
        key: "idDocumentNumber",
        label: "Numer dokumentu tożsamości",
        value: ({ idDocumentNumber }) => idDocumentNumber,
      },
      { key: "updatedBy", label: "Kto ostatnio zmienił", value: ({ row }) => accountName(row.updatedByAccountId) },
      {
        key: "updatedByAccountId",
        label: "Identyfikator konta osoby, która ostatnio zmieniła",
        value: ({ row }) => row.updatedByAccountId,
      },
      { key: "createdAt", label: "Data dodania", value: ({ row }) => row.createdAt },
      { key: "updatedAt", label: "Ostatnia zmiana", value: ({ row }) => row.updatedAt },
    ],
    rows: mapRows(
      readPages<EmployeeProfileModel>((tx, after, take) =>
        tx.employeeProfile.findMany({
          where: { organizationId, ...(after && { employeeId: { gt: after.employeeId } }) },
          orderBy: { employeeId: "asc" },
          take,
        }),
      ),
      (row) => [
        {
          row,
          pesel: decryptProfileField(
            getKeyring,
            row.peselEncrypted,
            { organizationId, recordId: row.employeeId, field: "pesel" },
            row.employeeId,
          ),
          bankAccount: decryptProfileField(
            getKeyring,
            row.bankAccountEncrypted,
            { organizationId, recordId: row.employeeId, field: "bankAccount" },
            row.employeeId,
          ),
          idDocumentNumber: decryptProfileField(
            getKeyring,
            row.idDocumentEncrypted,
            { organizationId, recordId: row.employeeId, field: "idDocumentNumber" },
            row.employeeId,
          ),
        },
      ],
    ),
  });

  await writer.addTable<DecryptedContractRow>({
    name: "umowy",
    description:
      "Umowy pracowników z historią zatrudnienia i wynagrodzeniami. Plik zawiera dane wrażliwe, przechowuj go bezpiecznie.",
    columns: [
      { key: "id", label: "Identyfikator", value: ({ row }) => row.id },
      { key: "employee", label: "Osoba", value: ({ row }) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: ({ row }) => row.employeeId },
      { key: "type", label: "Rodzaj umowy", value: ({ row }) => CONTRACT_TYPE_LABELS[row.type] },
      { key: "startDate", label: "Data rozpoczęcia", value: ({ row }) => toIsoDate(row.startDate) },
      { key: "endDate", label: "Data zakończenia", value: ({ row }) => toIsoDate(row.endDate) },
      {
        key: "fte",
        label: "Wymiar etatu",
        value: ({ row }) =>
          row.fteNumerator && row.fteDenominator ? `${row.fteNumerator}/${row.fteDenominator}` : null,
      },
      { key: "position", label: "Stanowisko", value: ({ row }) => row.position?.name ?? null },
      { key: "positionId", label: "Identyfikator stanowiska", value: ({ row }) => row.positionId },
      { key: "salaryAmount", label: "Wynagrodzenie", value: ({ salary }) => (salary ? Number(salary.amount) : null) },
      { key: "salaryCurrency", label: "Waluta wynagrodzenia", value: ({ salary }) => salary?.currency ?? null },
      {
        key: "salaryPeriod",
        label: "Okres wynagrodzenia",
        value: ({ salary }) => (salary ? SALARY_PERIOD_LABELS[salary.period] : null),
      },
      { key: "notes", label: "Uwagi", value: ({ row }) => row.notes },
      { key: "createdBy", label: "Kto dodał", value: ({ row }) => accountName(row.createdByAccountId) },
      {
        key: "createdByAccountId",
        label: "Identyfikator konta osoby, która dodała",
        value: ({ row }) => row.createdByAccountId,
      },
      { key: "createdAt", label: "Data dodania", value: ({ row }) => row.createdAt },
      { key: "updatedAt", label: "Ostatnia zmiana", value: ({ row }) => row.updatedAt },
    ],
    rows: mapRows(
      readPages<ContractWithPosition>((tx, after, take) =>
        tx.employmentContract.findMany({
          where: { organizationId, ...(after && { id: { gt: after.id } }) },
          orderBy: { id: "asc" },
          take,
          include: { position: { select: { name: true } } },
        }),
      ),
      (row) => [
        {
          row,
          salary: decryptContractSalary(
            getKeyring,
            row.salaryEncrypted,
            { organizationId, recordId: row.id, field: "salary" },
            row.id,
          ),
        },
      ],
    ),
  });

  await writer.addTable<LeaveEntitlementModel>({
    name: "wymiar-urlopow",
    description: "Roczne salda urlopu wypoczynkowego pracowników",
    columns: [
      { key: "year", label: "Rok", value: (row) => row.year },
      ...personColumns,
      { key: "baseDays", label: "Podstawa wymiaru (dni)", value: (row) => row.baseDays },
      { key: "entitledDays", label: "Wymiar urlopu (dni)", value: (row) => row.entitledDays },
      { key: "carriedOverDays", label: "Urlop zaległy (dni)", value: (row) => row.carriedOverDays },
      { key: "notes", label: "Uwagi", value: (row) => row.notes },
      { key: "updatedBy", label: "Kto ostatnio zmienił", value: (row) => accountName(row.updatedByAccountId) },
      {
        key: "updatedByAccountId",
        label: "Identyfikator konta osoby, która ostatnio zmieniła",
        value: (row) => row.updatedByAccountId,
      },
      { key: "createdAt", label: "Data dodania", value: (row) => row.createdAt },
      { key: "updatedAt", label: "Ostatnia zmiana", value: (row) => row.updatedAt },
    ],
    rows: readPages<LeaveEntitlementModel>((tx, after, take) =>
      tx.leaveEntitlement.findMany({
        where: {
          organizationId,
          ...(after && {
            OR: [{ employeeId: { gt: after.employeeId } }, { employeeId: after.employeeId, year: { gt: after.year } }],
          }),
        },
        orderBy: [{ employeeId: "asc" }, { year: "asc" }],
        take,
      }),
    ),
  });

  await writer.addTable<LeaveRequestModel>({
    name: "wnioski-urlopowe",
    description: "Wnioski i wpisy nieobecności z decyzjami",
    columns: [
      { key: "id", label: "Identyfikator", value: (row) => row.id },
      ...personColumns,
      { key: "type", label: "Rodzaj nieobecności", value: (row) => LEAVE_TYPE_LABELS[row.type] },
      { key: "startDate", label: "Początek", value: (row) => toIsoDate(row.startDate) },
      { key: "endDate", label: "Koniec", value: (row) => toIsoDate(row.endDate) },
      { key: "workingDays", label: "Dni pracy", value: (row) => row.workingDays },
      { key: "status", label: "Status", value: (row) => LEAVE_STATUS_LABELS[row.status] },
      { key: "note", label: "Uwagi", value: (row) => row.note },
      { key: "requestedBy", label: "Kto zgłosił", value: (row) => accountName(row.requestedByAccountId) },
      {
        key: "requestedByAccountId",
        label: "Identyfikator konta osoby, która zgłosiła",
        value: (row) => row.requestedByAccountId,
      },
      { key: "decidedBy", label: "Kto zdecydował", value: (row) => accountName(row.decidedByAccountId) },
      {
        key: "decidedByAccountId",
        label: "Identyfikator konta osoby, która zdecydowała",
        value: (row) => row.decidedByAccountId,
      },
      { key: "decidedAt", label: "Data decyzji", value: (row) => row.decidedAt },
      { key: "decisionNote", label: "Uwaga do decyzji", value: (row) => row.decisionNote },
      { key: "createdAt", label: "Data złożenia", value: (row) => row.createdAt },
      { key: "updatedAt", label: "Ostatnia zmiana", value: (row) => row.updatedAt },
    ],
    rows: readPages<LeaveRequestModel>((tx, after, take) =>
      tx.leaveRequest.findMany({
        where: { organizationId, ...(after && { id: { gt: after.id } }) },
        orderBy: { id: "asc" },
        take,
      }),
    ),
  });

  writer.describeFolder(
    "dokumenty",
    "Odszyfrowane pliki z akt osobowych (części A–E) i dokumentów dodatkowych. Przechowuj je bezpiecznie.",
  );
  const usedDocumentPaths = new Set<string>();

  async function* documentRowsWithFiles(): AsyncGenerator<ExportedDocumentRow> {
    const pages = readPages<EmployeeDocumentModel>((tx, after, take) =>
      tx.employeeDocument.findMany({
        where: { organizationId, ...(after && { id: { gt: after.id } }) },
        orderBy: { id: "asc" },
        take,
      }),
    );
    for await (const row of pages) {
      signal.throwIfAborted();
      let encryptedBytes: Uint8Array;
      try {
        encryptedBytes = await readFile(row.storageKey, signal);
      } catch (error) {
        if (signal.aborted) signal.throwIfAborted();
        if (error instanceof ApiFailure && error.status === 404) {
          yield { row, fileIncluded: false, archivePath: null };
          continue;
        }
        throw new DataExportError(`Nie udało się pobrać pliku w tabeli employee_documents (wiersz ${row.id})`);
      }
      const plainBytes = decryptDocumentFile(
        getKeyring,
        encryptedBytes,
        row.sha256,
        { organizationId, recordId: documentRecordId(row.employeeId, row.id), field: "file" },
        row.id,
      );
      const archivePath = allocateDocumentArchivePath(row, people.byEmployee.get(row.employeeId), usedDocumentPaths);
      await writer.addFile({ path: archivePath, data: plainBytes });
      yield { row, fileIncluded: true, archivePath };
    }
  }

  await writer.addTable<ExportedDocumentRow>({
    name: "dokumenty",
    description:
      "Metadane dokumentów z akt osobowych (części A–E) i dokumentów dodatkowych. Odszyfrowane pliki są w folderze dokumenty, przechowuj je bezpiecznie.",
    columns: [
      { key: "id", label: "Identyfikator", value: ({ row }) => row.id },
      { key: "employee", label: "Osoba", value: ({ row }) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: ({ row }) => row.employeeId },
      { key: "category", label: "Część akt", value: ({ row }) => DOCUMENT_CATEGORY_SHORT_LABELS[row.category] },
      { key: "title", label: "Tytuł", value: ({ row }) => row.title },
      { key: "fileName", label: "Nazwa pliku", value: ({ row }) => row.fileName },
      { key: "contentType", label: "Typ pliku", value: ({ row }) => row.contentType },
      { key: "sizeBytes", label: "Rozmiar (bajty)", value: ({ row }) => row.sizeBytes },
      { key: "sha256", label: "SHA-256", value: ({ row }) => row.sha256 },
      { key: "documentDate", label: "Data dokumentu", value: ({ row }) => toIsoDate(row.documentDate) },
      { key: "visibleToEmployee", label: "Widoczny dla pracownika", value: ({ row }) => row.visibleToEmployee },
      { key: "notes", label: "Uwagi", value: ({ row }) => row.notes },
      { key: "uploadedBy", label: "Kto dodał", value: ({ row }) => accountName(row.uploadedByAccountId) },
      {
        key: "uploadedByAccountId",
        label: "Identyfikator konta osoby, która dodała",
        value: ({ row }) => row.uploadedByAccountId,
      },
      { key: "fileIncluded", label: "Plik w archiwum", value: ({ fileIncluded }) => fileIncluded },
      { key: "archivePath", label: "Ścieżka w archiwum", value: ({ archivePath }) => archivePath },
      { key: "createdAt", label: "Data dodania", value: ({ row }) => row.createdAt },
      { key: "updatedAt", label: "Ostatnia zmiana", value: ({ row }) => row.updatedAt },
    ],
    rows: documentRowsWithFiles(),
  });

  const readTimesheets = () =>
    readPages<EmployeeTimesheetModel>((tx, after, take) =>
      tx.employeeTimesheet.findMany({
        where: {
          organizationId,
          ...(after && {
            OR: [
              { employeeId: { gt: after.employeeId } },
              { employeeId: after.employeeId, month: { gt: after.month } },
            ],
          }),
        },
        orderBy: [{ employeeId: "asc" }, { month: "asc" }],
        take,
      }),
    );

  await writer.addTable<{ row: EmployeeTimesheetModel; totals: TimesheetTotals | undefined }>({
    name: "ewidencja-czasu",
    description: "Zatwierdzone w TimoTime miesiące czasu pracy zapisane w ewidencji HiraHR",
    columns: [
      { key: "month", label: "Miesiąc", value: ({ row }) => row.month },
      { key: "employee", label: "Osoba", value: ({ row }) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: ({ row }) => row.employeeId },
      { key: "state", label: "Stan", value: ({ row }) => TIMESHEET_STATE_LABELS[row.state] },
      { key: "revision", label: "Numer zatwierdzenia", value: ({ row }) => row.revision },
      { key: "workMinutes", label: "Praca (minuty)", value: ({ totals }) => totals?.workMinutes },
      { key: "normMinutes", label: "Norma (minuty)", value: ({ totals }) => totals?.normMinutes },
      { key: "overtimeMinutes", label: "Nadgodziny (minuty)", value: ({ totals }) => totals?.overtimeMinutes },
      { key: "nightMinutes", label: "Praca w nocy (minuty)", value: ({ totals }) => totals?.nightMinutes },
      {
        key: "dayOffWorkMinutes",
        label: "Praca w dni wolne (minuty)",
        value: ({ totals }) => totals?.dayOffWorkMinutes,
      },
      { key: "absentDays", label: "Dni nieobecności", value: ({ totals }) => totals?.absentDays },
      { key: "approvedAt", label: "Data zatwierdzenia", value: ({ row }) => row.approvedAt },
      { key: "reopenedAt", label: "Data ponownego otwarcia", value: ({ row }) => row.reopenedAt },
      { key: "createdAt", label: "Data zapisania", value: ({ row }) => row.createdAt },
      { key: "updatedAt", label: "Ostatnia zmiana", value: ({ row }) => row.updatedAt },
    ],
    rows: mapRows(readTimesheets(), (row) => [{ row, totals: TimesheetTotals.safeParse(row.totals).data }]),
  });

  await writer.addTable<{ employeeId: string; day: z.infer<typeof StoredTimesheetDays>[number] }>({
    name: "dni-ewidencji-czasu",
    description: "Dni z miesięcy zapisanych w ewidencji czasu pracy HiraHR",
    columns: [
      { key: "date", label: "Dzień", value: ({ day }) => day.date },
      { key: "employee", label: "Osoba", value: ({ employeeId }) => people.byEmployee.get(employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: ({ employeeId }) => employeeId },
      { key: "workMinutes", label: "Praca (minuty)", value: ({ day }) => day.workMinutes },
      { key: "normMinutes", label: "Norma (minuty)", value: ({ day }) => day.normMinutes },
      { key: "overtimeMinutes", label: "Nadgodziny (minuty)", value: ({ day }) => day.overtimeMinutes },
      { key: "nightMinutes", label: "Praca w nocy (minuty)", value: ({ day }) => day.nightMinutes },
      { key: "dayOff", label: "Dzień wolny", value: ({ day }) => day.dayOff },
      { key: "absent", label: "Nieobecność", value: ({ day }) => day.absent },
    ],
    rows: mapRows(readTimesheets(), ({ employeeId, days }) =>
      (StoredTimesheetDays.safeParse(days).data ?? []).map((day) => ({ employeeId, day })),
    ),
  });

  await writeLaborCostTables(writer, ctx);

  await writer.addTable<SensitiveAccessLogModel>({
    name: "dostep-do-danych-wrazliwych",
    description: "Dziennik odczytów i zmian danych wrażliwych (kto, czyje dane, które pola i kiedy)",
    columns: [
      { key: "id", label: "Identyfikator", value: (row) => row.id },
      { key: "actor", label: "Kto", value: (row) => accountName(row.actorAccountId) },
      {
        key: "actorAccountId",
        label: "Identyfikator konta osoby wykonującej",
        value: (row) => row.actorAccountId,
      },
      { key: "employee", label: "Czyje dane", value: (row) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: (row) => row.employeeId },
      { key: "action", label: "Czynność", value: (row) => SENSITIVE_ACCESS_ACTION_LABELS[row.action] },
      { key: "fields", label: "Pola", value: (row) => formatSensitiveFields(row.fields) },
      { key: "createdAt", label: "Kiedy", value: (row) => row.createdAt },
    ],
    rows: readPages<SensitiveAccessLogModel>((tx, after, take) =>
      tx.sensitiveAccessLog.findMany({
        where: { organizationId, ...(after && { id: { gt: after.id } }) },
        orderBy: { id: "asc" },
        take,
      }),
    ),
  });

  await writer.addTable<DocumentAccessLogModel>({
    name: "dostep-do-dokumentow",
    description: "Dziennik operacji na dokumentach akt osobowych (dodanie, pobranie, zmiana, usunięcie)",
    columns: [
      { key: "id", label: "Identyfikator", value: (row) => row.id },
      { key: "actor", label: "Kto", value: (row) => accountName(row.actorAccountId) },
      {
        key: "actorAccountId",
        label: "Identyfikator konta osoby wykonującej",
        value: (row) => row.actorAccountId,
      },
      { key: "employee", label: "Czyje dokumenty", value: (row) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: (row) => row.employeeId },
      { key: "documentId", label: "Identyfikator dokumentu", value: (row) => row.documentId },
      { key: "documentTitle", label: "Tytuł dokumentu", value: (row) => row.documentTitle },
      { key: "category", label: "Część akt", value: (row) => DOCUMENT_CATEGORY_SHORT_LABELS[row.category] },
      { key: "action", label: "Czynność", value: (row) => DOCUMENT_LOG_ACTION_LABELS[row.action] },
      { key: "createdAt", label: "Kiedy", value: (row) => row.createdAt },
    ],
    rows: readPages<DocumentAccessLogModel>((tx, after, take) =>
      tx.documentAccessLog.findMany({
        where: { organizationId, ...(after && { id: { gt: after.id } }) },
        orderBy: { id: "asc" },
        take,
      }),
    ),
  });
}

/**
 * Koszty pracy (K-19, ADR-0128). Kosztu osoby ani sum tu nie ma, bo HiraHR ich nie zapisuje: przekazane sumy są
 * w eksporcie FynraFinance.
 */
async function writeLaborCostTables(
  writer: ExportWriter,
  { organizationId, people, readPages }: TableExportContext,
): Promise<void> {
  const accountName = (accountId: string) => people.byAccount.get(accountId);
  await writer.addTable<LaborCostSettingsModel>({
    name: "narzuty-pracodawcy",
    description: "Narzuty pracodawcy w procentach, którymi HiraHR liczy szacunkowy koszt pracy",
    columns: [
      { key: "employment", label: "Umowa o pracę (%)", value: (row) => surchargePercent(row.employmentSurchargeBp) },
      { key: "mandate", label: "Umowa zlecenie (%)", value: (row) => surchargePercent(row.mandateSurchargeBp) },
      {
        key: "specificTask",
        label: "Umowa o dzieło (%)",
        value: (row) => surchargePercent(row.specificTaskSurchargeBp),
      },
      { key: "updatedBy", label: "Kto zmienił", value: (row) => accountName(row.updatedByAccountId) },
      { key: "updatedAt", label: "Ostatnia zmiana", value: (row) => row.updatedAt },
    ],
    rows: readPages<LaborCostSettingsModel>((tx, after) =>
      after ? Promise.resolve([]) : tx.laborCostSettings.findMany({ where: { organizationId } }),
    ),
  });

  await writer.addTable<EmployeeCostUnitModel>({
    name: "jednostki-kosztow",
    description: "Jednostka, do której trafia koszt osoby należącej do kilku jednostek",
    columns: [
      { key: "employee", label: "Osoba", value: (row) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: (row) => row.employeeId },
      { key: "unitId", label: "Identyfikator jednostki", value: (row) => row.unitId },
      { key: "updatedBy", label: "Kto wybrał", value: (row) => accountName(row.updatedByAccountId) },
      { key: "updatedAt", label: "Ostatnia zmiana", value: (row) => row.updatedAt },
    ],
    rows: readPages<EmployeeCostUnitModel>((tx, after, take) =>
      tx.employeeCostUnit.findMany({
        where: { organizationId, ...(after && { employeeId: { gt: after.employeeId } }) },
        orderBy: { employeeId: "asc" },
        take,
      }),
    ),
  });

  await writer.addTable<KivotasksProjectModel>({
    name: "projekty-kivotasks",
    description: "Nazwy projektów z KivoTasks używane przy kosztach pracy",
    columns: [
      { key: "projectId", label: "Identyfikator projektu", value: (row) => row.projectId },
      { key: "name", label: "Nazwa", value: (row) => row.name },
      { key: "updatedAt", label: "Ostatnia zmiana", value: (row) => row.updatedAt },
    ],
    rows: readPages<KivotasksProjectModel>((tx, after, take) =>
      tx.kivotasksProject.findMany({
        where: { organizationId, ...(after && { projectId: { gt: after.projectId } }) },
        orderBy: { projectId: "asc" },
        take,
      }),
    ),
  });

  await writer.addTable<{ row: EmployeeProjectMonthModel; projectId: string | null; minutes: number }>({
    name: "czas-na-projektach",
    description: "Minuty osób na projektach KivoTasks w miesiącu; wiersz bez projektu to zadania bez projektu",
    columns: [
      { key: "month", label: "Miesiąc", value: ({ row }) => row.month },
      { key: "employee", label: "Osoba", value: ({ row }) => people.byEmployee.get(row.employeeId) },
      { key: "employeeId", label: "Identyfikator osoby", value: ({ row }) => row.employeeId },
      { key: "projectId", label: "Identyfikator projektu", value: ({ projectId }) => projectId },
      { key: "minutes", label: "Minuty", value: ({ minutes }) => minutes },
      { key: "updatedAt", label: "Ostatnia zmiana", value: ({ row }) => row.updatedAt },
    ],
    rows: mapRows(
      readPages<EmployeeProjectMonthModel>((tx, after, take) =>
        tx.employeeProjectMonth.findMany({
          where: {
            organizationId,
            ...(after && {
              OR: [
                { employeeId: { gt: after.employeeId } },
                { employeeId: after.employeeId, month: { gt: after.month } },
              ],
            }),
          },
          orderBy: [{ employeeId: "asc" }, { month: "asc" }],
          take,
        }),
      ),
      (row) => [
        ...StoredProjectMinutes.parse(row.projects).map((project) => ({ row, ...project })),
        ...(row.otherMinutes > 0 ? [{ row, projectId: null, minutes: row.otherMinutes }] : []),
      ],
    ),
  });

  await writer.addTable<LaborCostPublicationModel>({
    name: "przekazane-koszty-pracy",
    description: "Miesiące, których sumy kosztów pracy przekazano do FynraFinance (bez kwot)",
    columns: [
      { key: "month", label: "Miesiąc", value: (row) => row.month },
      { key: "revision", label: "Wersja", value: (row) => row.revision },
      { key: "employeeCount", label: "Liczba osób z kosztem", value: (row) => row.employeeCount },
      { key: "missingCount", label: "Liczba osób z brakami", value: (row) => row.missingCount },
      { key: "publishedBy", label: "Kto przekazał", value: (row) => accountName(row.publishedByAccountId) },
      { key: "publishedAt", label: "Kiedy", value: (row) => row.publishedAt },
    ],
    rows: readPages<LaborCostPublicationModel>((tx, after, take) =>
      tx.laborCostPublication.findMany({
        where: { organizationId, ...(after && { month: { gt: after.month } }) },
        orderBy: { month: "asc" },
        take,
      }),
    ),
  });
}
