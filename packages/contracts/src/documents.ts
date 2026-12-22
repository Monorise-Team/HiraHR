/**
 * Kontrakt akt osobowych i dokumentów HiraHR (etap 3, ADR-0104): części A–E rozporządzenia o dokumentacji
 * pracowniczej oraz dokumenty dodatkowe, terminy przechowywania (art. 94 pkt 9b KP) i limit miejsca firmy.
 */
import { z } from "zod";
import { IsoDate, PageCursor, PageLimit } from "./people.js";

export const DOCUMENT_CATEGORIES = ["A", "B", "C", "D", "E", "OTHER"] as const;
export const DocumentCategory = z.enum(DOCUMENT_CATEGORIES);
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

/**
 * Domyślna widoczność dokumentu dla samego pracownika według części akt:
 * części A, B i C pracownik widzi domyślnie; część D (kary), E (trzeźwość) i dokumenty dodatkowe są ukryte.
 */
export const DEFAULT_VISIBLE_TO_EMPLOYEE: Readonly<Record<DocumentCategory, boolean>> = {
  A: true,
  B: true,
  C: true,
  D: false,
  E: false,
  OTHER: false,
};

/** Dozwolone typy MIME dokumentów rozpoznawane po bajtach magicznych (PDF, obrazy i formaty biurowe). */
export const DOCUMENT_CONTENT_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
] as const;
export const DocumentContentType = z.enum(DOCUMENT_CONTENT_TYPES);
export type DocumentContentType = (typeof DOCUMENT_CONTENT_TYPES)[number];

export const RETENTION_REASONS = ["EMPLOYED", "ENDED", "NO_EMPLOYMENT_CONTRACT"] as const;
export const RetentionReason = z.enum(RETENTION_REASONS);
export type RetentionReason = (typeof RETENTION_REASONS)[number];

export const STORAGE_USAGE_STATES = ["OK", "WARNING", "FULL"] as const;
export const StorageUsageState = z.enum(STORAGE_USAGE_STATES);
export type StorageUsageState = (typeof STORAGE_USAGE_STATES)[number];

const Uuid = z.string().uuid();

/** Znaki sterujące C0, DEL i C1 (bez wyrażenia regularnego, reguła no-control-regex). */
function hasTitleControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Znaki sterujące poza tabulatorem i końcami wierszy (dla wielowierszowych uwag). */
function hasDisallowedNoteControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

const documentTitle = z
  .string()
  .trim()
  .min(1, "Podaj tytuł dokumentu")
  .max(200, "Tytuł dokumentu może mieć najwyżej 200 znaków")
  .refine((value) => !hasTitleControlCharacters(value), "Tytuł dokumentu zawiera niedozwolone znaki");

const documentNotes = z
  .string()
  .trim()
  .max(1000, "Uwagi mogą mieć najwyżej 1000 znaków")
  .refine((value) => !hasDisallowedNoteControlCharacters(value), "Uwagi zawierają niedozwolone znaki");

// ── Odpowiedzi ─────────────────────────────────────────────────────────────

export const DocumentUploadedBy = z.object({
  accountId: Uuid,
  name: z.string(),
});
export type DocumentUploadedBy = z.infer<typeof DocumentUploadedBy>;

export const DocumentAccess = z.object({
  canManage: z.boolean(),
});
export type DocumentAccess = z.infer<typeof DocumentAccess>;

export const EmployeeDocument = z.object({
  id: Uuid,
  employeeId: Uuid,
  category: DocumentCategory,
  title: z.string(),
  fileName: z.string(),
  contentType: DocumentContentType,
  sizeBytes: z.number().int().min(1),
  documentDate: IsoDate.nullable(),
  visibleToEmployee: z.boolean(),
  notes: z.string().nullable(),
  uploadedBy: DocumentUploadedBy.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  contentUrl: z.string(),
  access: DocumentAccess,
});
export type EmployeeDocument = z.infer<typeof EmployeeDocument>;

export const DocumentRetention = z.object({
  until: IsoDate.nullable(),
  reason: RetentionReason,
  employmentEndDate: IsoDate.nullable(),
  expired: z.boolean(),
});
export type DocumentRetention = z.infer<typeof DocumentRetention>;

export const DocumentCategoryCounts = z.object({
  A: z.number().int().min(0),
  B: z.number().int().min(0),
  C: z.number().int().min(0),
  D: z.number().int().min(0),
  E: z.number().int().min(0),
  OTHER: z.number().int().min(0),
});
export type DocumentCategoryCounts = z.infer<typeof DocumentCategoryCounts>;

export const DocumentsSummaryAccess = z.object({
  /** Widzi wszystkie dokumenty tej osoby (`documents.read` albo `documents.manage` obejmujące osobę). */
  canRead: z.boolean(),
  canManage: z.boolean(),
  canUpload: z.boolean(),
});
export type DocumentsSummaryAccess = z.infer<typeof DocumentsSummaryAccess>;

export const DocumentsSummary = z.object({
  employeeId: Uuid,
  retention: DocumentRetention,
  counts: DocumentCategoryCounts,
  access: DocumentsSummaryAccess,
});
export type DocumentsSummary = z.infer<typeof DocumentsSummary>;

/** Miejsce na pliki firmy, wspólne dla wszystkich aplikacji (ADR-0121). */
export const DocumentStorageUsage = z.object({
  /** Pliki firmy we wszystkich aplikacjach; gdy `quotaBytes` jest puste, tylko dokumenty HiraHR. */
  usedBytes: z.number().int().min(0),
  /** Limit firmy z Core; `null`, gdy Core nie odpowiada. Dokumenty są wtedy przyjmowane. */
  quotaBytes: z.number().int().min(0).nullable(),
  maxFileBytes: z.number().int().min(1),
  usedRatio: z.number().min(0),
  state: StorageUsageState,
});
export type DocumentStorageUsage = z.infer<typeof DocumentStorageUsage>;

// ── Żądania ────────────────────────────────────────────────────────────────

export const UploadDocumentFields = z
  .object({
    category: DocumentCategory,
    title: documentTitle.optional(),
    documentDate: IsoDate.optional(),
    visibleToEmployee: z
      .enum(["true", "false"])
      .optional()
      .transform((value) => (value === undefined ? undefined : value === "true")),
    notes: documentNotes.optional(),
  })
  .strict();
export type UploadDocumentFields = z.input<typeof UploadDocumentFields>;
export type ParsedUploadDocumentFields = z.infer<typeof UploadDocumentFields>;

export const UpdateDocumentInput = z
  .object({
    title: documentTitle.optional(),
    category: DocumentCategory.optional(),
    documentDate: IsoDate.nullable().optional(),
    visibleToEmployee: z.boolean().optional(),
    notes: documentNotes.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "Podaj co najmniej jedno pole do zmiany");
export type UpdateDocumentInput = z.input<typeof UpdateDocumentInput>;

export const DocumentsQuery = z.object({
  category: DocumentCategory.optional(),
  limit: PageLimit,
  cursor: PageCursor.optional(),
});
export type DocumentsQuery = z.input<typeof DocumentsQuery>;
export type ParsedDocumentsQuery = z.infer<typeof DocumentsQuery>;
