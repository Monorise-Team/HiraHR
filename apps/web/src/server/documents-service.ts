import "server-only";
import {
  DEFAULT_VISIBLE_TO_EMPLOYEE,
  DocumentsQuery,
  EMPLOYMENT_CONTRACT_TYPES,
  HIRAHR_PERMISSIONS,
  UpdateDocumentInput,
  UploadDocumentFields,
  type ContractType,
  type DocumentCategory,
  type DocumentCategoryCounts,
  type DocumentContentType,
  type DocumentRetention,
  type DocumentsSummary,
  type DocumentStorageUsage,
  type EmployeeDocument,
  type PaginatedResult,
} from "@hirahr/contracts";
import { uuidv7, withUser } from "@hirahr/db";
import type { NextRequest } from "next/server";
import { ApiFailure } from "./api";
import type { Caller } from "./auth";
import { config } from "./config";
import { getDb } from "./db";
import {
  buildContentDisposition,
  buildDocumentStorageKey,
  computeSha256Hex,
  computeStorageUsage,
  detectDocumentContentType,
  documentContentUrl,
  formatMaxFileLimitMessage,
  formatStorageLimitMessage,
  documentContentHeaders,
  isInlineDocumentContentType,
  MULTIPART_CONTENT_LENGTH_OVERHEAD_BYTES,
  readBoundedMultipartBody,
  sanitizeDocumentFileName,
  titleFromFileName,
} from "./document-helpers";
import {
  canSeeDocument,
  DOCUMENT_NOT_FOUND_MESSAGE,
  loadDocumentsContext,
  type DocumentsContext,
} from "./documents-access";
import { decryptBytes, encryptBytes } from "./field-encryption";
import { deleteObject, getObject, putObject } from "./file-storage";
import { decodeCursor, encodeCursor, fromIsoDate, queryRecord, toIsoDate, todayInPoland } from "./people-service";
import { assertPermission, assertProductAccess, getPermissionSnapshot } from "./permissions";
import { assertPersonNotRemoved, assertPersonWritable } from "./person-removals";
import { getStorageAllowance, reportStorageChange } from "./storage-limit";

/**
 * Identyfikator w AAD szyfrowania pliku: firma jest w AAD osobno, a pracownik i dokument tutaj,
 * więc szyfrogramu nie da się podpiąć pod dokument innej osoby ani innej firmy.
 */
export function documentRecordId(employeeId: string, documentId: string): string {
  return `${employeeId}:${documentId}`;
}

const UNSUPPORTED_FILE_TYPE_MESSAGE =
  "Nieobsługiwany typ pliku. Dozwolone: PDF, PNG, JPEG, GIF, WebP, DOCX, XLSX, ODT, ODS.";

// ── Termin przechowywania akt (art. 94 pkt 9b KP) ───────────────────────────

export interface RetentionContractInput {
  readonly type: ContractType;
  readonly endDate: string | Date | null;
}

function normalizeRetentionDate(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? toIsoDate(value) : value;
}

/**
 * Wylicza termin przechowywania akt osobowych (10 lat od końca roku kalendarzowego, w którym ustał
 * stosunek pracy — art. 94 pkt 9b Kodeksu pracy). Brane są pod uwagę wyłącznie umowy o pracę
 * (`EMPLOYMENT_CONTRACT_TYPES`); zlecenie, dzieło i B2B nie tworzą akt osobowych z KP.
 */
export function computeRetention(contracts: readonly RetentionContractInput[], today: string): DocumentRetention {
  const employment = contracts
    .filter((contract) => EMPLOYMENT_CONTRACT_TYPES.includes(contract.type))
    .map((contract) => normalizeRetentionDate(contract.endDate));
  if (employment.length === 0) {
    return { until: null, reason: "NO_EMPLOYMENT_CONTRACT", employmentEndDate: null, expired: false };
  }
  if (employment.some((endDate) => endDate === null || endDate >= today)) {
    return { until: null, reason: "EMPLOYED", employmentEndDate: null, expired: false };
  }
  let latestEnd = employment[0]!;
  for (const endDate of employment) {
    if (endDate && endDate > latestEnd) {
      latestEnd = endDate;
    }
  }
  const endYear = Number(latestEnd.slice(0, 4));
  const until = `${endYear + 10}-12-31`;
  return {
    until,
    reason: "ENDED",
    employmentEndDate: latestEnd,
    expired: today > until,
  };
}

// ── Pomocnicze ──────────────────────────────────────────────────────────────

interface DocumentRow {
  id: string;
  employeeId: string;
  category: DocumentCategory;
  title: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  documentDate: Date | null;
  visibleToEmployee: boolean;
  notes: string | null;
  uploadedByAccountId: string;
  createdAt: Date;
  updatedAt: Date;
}

const documentSelect = {
  id: true,
  employeeId: true,
  category: true,
  title: true,
  fileName: true,
  contentType: true,
  sizeBytes: true,
  sha256: true,
  storageKey: true,
  documentDate: true,
  visibleToEmployee: true,
  notes: true,
  uploadedByAccountId: true,
  createdAt: true,
  updatedAt: true,
} as const;

function resolveUploader(
  accountId: string,
  context: DocumentsContext,
  caller: Caller,
): { accountId: string; name: string } | null {
  const fromDir = context.directory.peopleByAccount.get(accountId);
  if (fromDir) return { accountId, name: fromDir.fullName };
  if (accountId === caller.accountId) {
    const fromSession = caller.session?.profile.name?.trim();
    if (fromSession) return { accountId, name: fromSession };
  }
  return null;
}

/** Przyciski zmian w interfejsie: akt osoby z usuniętymi danymi nikt nie zmienia (K-26). */
function canManageInView(context: DocumentsContext): boolean {
  return context.access.canManage && context.removal === null;
}

function toDocumentView(row: DocumentRow, context: DocumentsContext, caller: Caller): EmployeeDocument {
  return {
    id: row.id,
    employeeId: row.employeeId,
    category: row.category,
    title: row.title,
    fileName: row.fileName,
    contentType: row.contentType as DocumentContentType,
    sizeBytes: row.sizeBytes,
    documentDate: toIsoDate(row.documentDate),
    visibleToEmployee: row.visibleToEmployee,
    notes: row.notes,
    uploadedBy: resolveUploader(row.uploadedByAccountId, context, caller),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    contentUrl: documentContentUrl(row.id),
    access: { canManage: canManageInView(context) },
  };
}

async function deleteObjectBestEffort(storageKey: string, documentId: string): Promise<void> {
  try {
    await deleteObject(storageKey);
  } catch (error) {
    const label = error instanceof Error ? error.name : "UnknownError";
    console.warn(`[hirahr.documents] Nie udało się usunąć obiektu dokumentu ${documentId} (${label}).`);
  }
}

async function getOrganizationStorageUsedBytes(caller: Caller): Promise<number> {
  const aggregate = await withUser(getDb(), caller, (tx) =>
    tx.employeeDocument.aggregate({ _sum: { sizeBytes: true } }),
  );
  return Number(aggregate._sum.sizeBytes ?? 0);
}

async function loadVisibleDocument(
  caller: Caller,
  documentId: string,
): Promise<{ document: DocumentRow; context: DocumentsContext }> {
  assertProductAccess(await getPermissionSnapshot(caller));
  const document = await withUser(getDb(), caller, (tx) =>
    tx.employeeDocument.findUnique({ where: { id: documentId }, select: documentSelect }),
  );
  if (!document) {
    throw new ApiFailure(404, "NOT_FOUND", DOCUMENT_NOT_FOUND_MESSAGE);
  }
  const context = await loadDocumentsContext(caller, document.employeeId, {
    hideForbidden: true,
    notFoundMessage: DOCUMENT_NOT_FOUND_MESSAGE,
  });
  if (!canSeeDocument(context.access, document)) {
    throw new ApiFailure(404, "NOT_FOUND", DOCUMENT_NOT_FOUND_MESSAGE);
  }
  return { document, context };
}

function isTimeIdCursor(value: unknown): value is { t: string; id: string } {
  const candidate = value as { t?: unknown; id?: unknown };
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof candidate.t === "string" &&
    !Number.isNaN(Date.parse(candidate.t)) &&
    typeof candidate.id === "string" &&
    /^[0-9a-f-]{36}$/i.test(candidate.id)
  );
}

// ── Lista i podsumowanie ────────────────────────────────────────────────────

export async function listEmployeeDocuments(
  caller: Caller,
  employeeId: string,
  searchParams: URLSearchParams,
): Promise<PaginatedResult<EmployeeDocument>> {
  const context = await loadDocumentsContext(caller, employeeId);
  const query = DocumentsQuery.parse(queryRecord(searchParams));
  const cursor = decodeCursor(query.cursor, isTimeIdCursor);

  const rows = await withUser(getDb(), caller, (tx) =>
    tx.employeeDocument.findMany({
      where: {
        employeeId,
        ...(query.category ? { category: query.category } : {}),
        ...(!context.access.canRead ? { visibleToEmployee: true } : {}),
        ...(cursor
          ? {
              OR: [{ createdAt: { lt: new Date(cursor.t) } }, { createdAt: new Date(cursor.t), id: { lt: cursor.id } }],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit + 1,
      select: documentSelect,
    }),
  );

  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => toDocumentView(row, context, caller)),
    nextCursor:
      rows.length > query.limit && last ? encodeCursor({ t: last.createdAt.toISOString(), id: last.id }) : null,
  };
}

export async function getDocumentsSummary(caller: Caller, employeeId: string): Promise<DocumentsSummary> {
  const context = await loadDocumentsContext(caller, employeeId);
  const { contracts, grouped } = await withUser(getDb(), caller, async (tx) => ({
    contracts: await tx.employmentContract.findMany({
      where: { employeeId },
      select: { type: true, endDate: true },
    }),
    grouped: await tx.employeeDocument.groupBy({
      by: ["category"],
      where: {
        employeeId,
        ...(!context.access.canRead ? { visibleToEmployee: true } : {}),
      },
      _count: { _all: true },
    }),
  }));

  const counts: DocumentCategoryCounts = { A: 0, B: 0, C: 0, D: 0, E: 0, OTHER: 0 };
  for (const row of grouped) {
    counts[row.category] = row._count._all;
  }

  const retention = computeRetention(
    contracts.map((contract) => ({ type: contract.type, endDate: toIsoDate(contract.endDate) })),
    todayInPoland(),
  );

  return {
    employeeId,
    retention,
    counts,
    access: {
      canRead: context.access.canRead,
      canManage: canManageInView(context),
      canUpload: canManageInView(context),
    },
  };
}

// ── Wysyłanie dokumentu ─────────────────────────────────────────────────────

export async function uploadEmployeeDocument(
  caller: Caller,
  employeeId: string,
  request: NextRequest,
): Promise<EmployeeDocument> {
  const context = await loadDocumentsContext(caller, employeeId);
  if (!context.access.canManage) {
    throw new ApiFailure(403, "PERMISSION_DENIED", "Brak uprawnienia do dodawania dokumentów tej osoby");
  }
  await assertPersonNotRemoved(getDb(), caller.organizationId, employeeId);

  const maxBytes = config.documentMaxBytes;
  const maxBodyBytes = maxBytes + MULTIPART_CONTENT_LENGTH_OVERHEAD_BYTES;

  // Wstępna kontrola Content-Length przed wczytaniem treści żądania
  const rawContentLength = request.headers.get("content-length");
  if (rawContentLength !== null) {
    const parsedLength = Number(rawContentLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes) {
      throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", formatMaxFileLimitMessage(maxBytes));
    }
  }

  const rawContentType = request.headers.get("content-type") ?? "";
  if (!rawContentType.toLowerCase().includes("multipart/form-data")) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Oczekiwano żądania multipart/form-data");
  }

  const bodyBytes = await readBoundedMultipartBody(request, maxBodyBytes, maxBytes);

  let formData: FormData;
  try {
    formData = await new Response(bodyBytes, { headers: { "content-type": rawContentType } }).formData();
  } catch {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawna treść multipart/form-data");
  }

  const fileEntries = formData.getAll("file");
  if (fileEntries.length !== 1) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
      { field: "file", message: "Żądanie musi zawierać dokładnie jeden plik w polu file" },
    ]);
  }

  const filePart = fileEntries[0]!;
  if (typeof filePart === "string" || typeof filePart.arrayBuffer !== "function") {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
      { field: "file", message: "Pole file musi zawierać plik" },
    ]);
  }

  if (filePart.size <= 0) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
      { field: "file", message: "Plik nie może być pusty" },
    ]);
  }
  if (filePart.size > maxBytes) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", formatMaxFileLimitMessage(maxBytes));
  }

  const rawFields: Record<string, string> = {};
  for (const [name, value] of formData.entries()) {
    if (name === "file") continue;
    if (typeof value !== "string") {
      throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
        { field: name, message: "Pole tekstowe nie może być plikiem" },
      ]);
    }
    if (name in rawFields) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
        { field: name, message: "Powtórzone pole formularza" },
      ]);
    }
    rawFields[name] = value;
  }

  const fieldsInput: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawFields)) {
    if (name === "title") {
      if (value.trim() !== "") fieldsInput.title = value;
      continue;
    }
    if ((name === "documentDate" || name === "visibleToEmployee" || name === "notes") && value.trim() === "") {
      continue;
    }
    fieldsInput[name] = value;
  }

  const fields = UploadDocumentFields.parse(fieldsInput);

  const bytes = new Uint8Array(await filePart.arrayBuffer());
  if (bytes.byteLength <= 0) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
      { field: "file", message: "Plik nie może być pusty" },
    ]);
  }
  if (bytes.byteLength > maxBytes) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", formatMaxFileLimitMessage(maxBytes));
  }

  const rawFileName = "name" in filePart && typeof filePart.name === "string" ? filePart.name : "";
  const fileName = sanitizeDocumentFileName(rawFileName);
  const detectedType = detectDocumentContentType(bytes, fileName);
  if (!detectedType) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
      { field: "file", message: UNSUPPORTED_FILE_TYPE_MESSAGE },
    ]);
  }

  const title = fields.title ?? titleFromFileName(fileName);
  const visibleToEmployee = fields.visibleToEmployee ?? DEFAULT_VISIBLE_TO_EMPLOYEE[fields.category];
  const documentDate = fields.documentDate ? fromIsoDate(fields.documentDate) : null;
  const notes = fields.notes ? fields.notes : null;
  const sha256 = computeSha256Hex(bytes);

  // Szybkie wstępne sprawdzenie wspólnego limitu miejsca firmy przed szyfrowaniem i zapisem do S3 (ADR-0121)
  const allowance = await getStorageAllowance(caller.organizationId);
  if (allowance !== null) {
    const preUsedBytes = await getOrganizationStorageUsedBytes(caller);
    if (preUsedBytes + bytes.byteLength > allowance.quotaBytes) {
      throw new ApiFailure(409, "STORAGE_QUOTA_EXCEEDED", formatStorageLimitMessage(allowance.limitBytes));
    }
  }

  const documentId = uuidv7();
  const storageKey = buildDocumentStorageKey({
    organizationId: caller.organizationId,
    employeeId,
    documentId,
  });

  const encrypted = encryptBytes(bytes, {
    organizationId: caller.organizationId,
    recordId: documentRecordId(employeeId, documentId),
    field: "file",
  });

  await putObject(storageKey, encrypted.data, "application/octet-stream");

  let created: DocumentRow;
  try {
    created = await withUser(getDb(), caller, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('hirahr:documents:' || ${caller.organizationId}, 0))`;
      await assertPersonWritable(tx, caller.organizationId, employeeId);
      const aggregate = await tx.employeeDocument.aggregate({ _sum: { sizeBytes: true } });
      const currentUsed = Number(aggregate._sum.sizeBytes ?? 0);
      if (allowance !== null && currentUsed + bytes.byteLength > allowance.quotaBytes) {
        throw new ApiFailure(409, "STORAGE_QUOTA_EXCEEDED", formatStorageLimitMessage(allowance.limitBytes));
      }
      await tx.documentOrganization.createMany({
        data: [{ organizationId: caller.organizationId }],
        skipDuplicates: true,
      });
      const row = await tx.employeeDocument.create({
        data: {
          id: documentId,
          organizationId: caller.organizationId,
          employeeId,
          category: fields.category,
          title,
          fileName,
          contentType: detectedType,
          sizeBytes: bytes.byteLength,
          sha256,
          storageKey,
          encryptionKeyId: encrypted.keyId,
          documentDate,
          visibleToEmployee,
          notes,
          uploadedByAccountId: caller.accountId,
        },
        select: documentSelect,
      });
      await tx.documentAccessLog.create({
        data: {
          id: uuidv7(),
          organizationId: caller.organizationId,
          actorAccountId: caller.accountId,
          employeeId,
          documentId: row.id,
          documentTitle: row.title,
          category: row.category,
          action: "UPLOAD",
        },
      });
      return row;
    });
  } catch (error) {
    await deleteObjectBestEffort(storageKey, documentId);
    throw error;
  }
  reportStorageChange(caller.organizationId);

  return toDocumentView(created, context, caller);
}

// ── Pobieranie zawartości ───────────────────────────────────────────────────

export async function getDocumentContent(caller: Caller, documentId: string, request: NextRequest): Promise<Response> {
  const { document } = await loadVisibleDocument(caller, documentId);

  // Każde otwarcie akt trafia do dziennika, więc bez skrótu w nagłówkach i bez odpowiedzi 304 z pamięci przeglądarki
  const encryptedBytes = await getObject(document.storageKey, { abortSignal: request.signal });
  const plainBytes = decryptBytes(encryptedBytes, {
    organizationId: caller.organizationId,
    recordId: documentRecordId(document.employeeId, document.id),
    field: "file",
  });

  const actualSha256 = computeSha256Hex(plainBytes);
  if (actualSha256 !== document.sha256) {
    console.error(`[hirahr.documents] Niezgodny skrót SHA-256 dokumentu ${document.id}`);
    throw new ApiFailure(500, "INTERNAL_ERROR", "Nie udało się zweryfikować integralności dokumentu");
  }

  await withUser(getDb(), caller, (tx) =>
    tx.documentAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId: caller.organizationId,
        actorAccountId: caller.accountId,
        employeeId: document.employeeId,
        documentId: document.id,
        documentTitle: document.title,
        category: document.category,
        action: "DOWNLOAD",
      },
    }),
  );

  // Widok na ten sam bufor zamiast kopii (plik może mieć 25 MB)
  return new Response(new Uint8Array(plainBytes.buffer as ArrayBuffer, plainBytes.byteOffset, plainBytes.byteLength), {
    status: 200,
    headers: {
      ...documentContentHeaders(document.contentType, isInlineDocumentContentType(document.contentType)),
      "Content-Type": document.contentType,
      "Content-Length": String(plainBytes.byteLength),
      "Content-Disposition": buildContentDisposition(document.fileName, document.contentType),
    },
  });
}

// ── Zmiana metadanych i usuwanie ────────────────────────────────────────────

export async function updateEmployeeDocument(
  caller: Caller,
  documentId: string,
  raw: unknown,
): Promise<EmployeeDocument> {
  const { document, context } = await loadVisibleDocument(caller, documentId);
  if (!context.access.canManage) {
    throw new ApiFailure(403, "PERMISSION_DENIED", "Brak uprawnienia do zmiany tego dokumentu");
  }
  const input = UpdateDocumentInput.parse(raw);

  const updated = await withUser(getDb(), caller, async (tx) => {
    await assertPersonWritable(tx, caller.organizationId, document.employeeId);
    // Blokada wiersza: równoczesne usunięcie kończy się 404, a nie błędem Prisma (P2025)
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "public"."employee_documents" WHERE id = ${document.id}::uuid FOR UPDATE`;
    if (locked.length === 0) {
      throw new ApiFailure(404, "NOT_FOUND", DOCUMENT_NOT_FOUND_MESSAGE);
    }
    const row = await tx.employeeDocument.update({
      where: { id: document.id },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.documentDate !== undefined
          ? { documentDate: input.documentDate ? fromIsoDate(input.documentDate) : null }
          : {}),
        ...(input.visibleToEmployee !== undefined ? { visibleToEmployee: input.visibleToEmployee } : {}),
        ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
      },
      select: documentSelect,
    });
    await tx.documentAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId: caller.organizationId,
        actorAccountId: caller.accountId,
        employeeId: row.employeeId,
        documentId: row.id,
        documentTitle: row.title,
        category: row.category,
        action: "UPDATE",
      },
    });
    return row;
  });

  return toDocumentView(updated, context, caller);
}

export async function deleteEmployeeDocument(caller: Caller, documentId: string): Promise<void> {
  const { document, context } = await loadVisibleDocument(caller, documentId);
  if (!context.access.canManage) {
    throw new ApiFailure(403, "PERMISSION_DENIED", "Brak uprawnienia do usunięcia tego dokumentu");
  }

  await withUser(getDb(), caller, async (tx) => {
    await assertPersonWritable(tx, caller.organizationId, document.employeeId);
    const removed = await tx.employeeDocument.deleteMany({ where: { id: document.id } });
    if (removed.count === 0) {
      throw new ApiFailure(404, "NOT_FOUND", DOCUMENT_NOT_FOUND_MESSAGE);
    }
    await tx.documentAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId: caller.organizationId,
        actorAccountId: caller.accountId,
        employeeId: document.employeeId,
        documentId: document.id,
        documentTitle: document.title,
        category: document.category,
        action: "DELETE",
      },
    });
  });

  reportStorageChange(caller.organizationId);
  await deleteObjectBestEffort(document.storageKey, document.id);
}

// ── Zużycie miejsca firmy ───────────────────────────────────────────────────

export async function getDocumentStorageUsage(caller: Caller): Promise<DocumentStorageUsage> {
  await assertPermission(caller, HIRAHR_PERMISSIONS.keys["documents.manage"]);
  const allowance = await getStorageAllowance(caller.organizationId);
  const documentsBytes = await getOrganizationStorageUsedBytes(caller);
  return computeStorageUsage(documentsBytes, allowance, config.documentMaxBytes);
}
