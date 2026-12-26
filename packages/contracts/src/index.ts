/**
 * Kontrakt API HiraHR (`https://hira.monorise.studio/api/v1`): schematy i typy wspólne dla serwera
 * i przeglądarki. Format odpowiedzi jak w standardzie API Monorise: `{ data, meta, error }`.
 */
import { z } from "zod";

export const API_PREFIX = "/api/v1";

// ── Odpowiedzi i błędy ──────────────────────────────────────────────────────

export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "PRODUCT_ACCESS_REQUIRED",
  "NOT_FOUND",
  "VALIDATION_FAILED",
  "CONFLICT",
  "PAYLOAD_TOO_LARGE",
  "STORAGE_QUOTA_EXCEEDED",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
] as const;
export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ApiErrorDetail = z.object({
  field: z.string().optional(),
  message: z.string(),
});
export type ApiErrorDetail = z.infer<typeof ApiErrorDetail>;

export const ApiErrorBody = z.object({
  code: ErrorCode,
  message: z.string(),
  details: z.array(ApiErrorDetail),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

export const ApiMeta = z.object({
  requestId: z.string(),
});
export type ApiMeta = z.infer<typeof ApiMeta>;

export const ApiListMeta = ApiMeta.extend({
  nextCursor: z.string().nullable(),
});
export type ApiListMeta = z.infer<typeof ApiListMeta>;

/** Koperta udanej odpowiedzi listy: `{ data: [...], meta: { requestId, nextCursor }, error: null }`. */
export function apiListSuccessSchema<T extends z.ZodType>(data: T) {
  return z.object({
    data,
    meta: ApiListMeta,
    error: z.null(),
  });
}

export interface PaginatedResult<T> {
  items: T[];
  nextCursor: string | null;
}

/** Koperta udanej odpowiedzi API HiraHR: `{ data, meta, error: null }` (ADR-0044). */
export function apiSuccessSchema<T extends z.ZodType>(data: T) {
  return z.object({
    data,
    meta: ApiMeta,
    error: z.null(),
  });
}

/** Koperta odpowiedzi błędu API HiraHR: `{ data: null, meta, error }` (ADR-0044). */
export function apiErrorSchema<T extends z.ZodType = typeof ApiErrorBody>(error?: T) {
  return z.object({
    data: z.null(),
    meta: ApiMeta,
    error: (error ?? ApiErrorBody) as T,
  });
}

export const ApiErrorResponse = apiErrorSchema();
export type ApiErrorResponse = z.infer<typeof ApiErrorResponse>;

export interface ApiResponse<T> {
  data: T | null;
  meta: { requestId?: string; [key: string]: unknown };
  error: ApiErrorBody | null;
}

export const Health = z.object({
  status: z.literal("ok"),
  version: z.string().nullable(),
});
export type Health = z.infer<typeof Health>;

// ── Zalogowana osoba i firma (z MonoriseCore) ───────────────────────────────

/**
 * Możliwości zalogowanej osoby w HiraHR wyliczone z migawki uprawnień Core.
 * `readSensitive` i `updateSensitive` są prawdziwe tylko przy zakresie całej firmy (ADR-0104).
 * Samoobsługa (własna kartoteka, saldo i wnioski) nie zależy od tych pól.
 */
export const Capabilities = z.object({
  hasProductAccess: z.boolean(),
  readEmployees: z.boolean(),
  updateEmployees: z.boolean(),
  /** Zatrudnianie nowych osób (K-06): `employees.update` w zakresie całej firmy. */
  hireEmployees: z.boolean(),
  readSensitive: z.boolean(),
  updateSensitive: z.boolean(),
  requestLeave: z.boolean(),
  approveLeave: z.boolean(),
  manageLeave: z.boolean(),
  readDocuments: z.boolean(),
  manageDocuments: z.boolean(),
  manageSettings: z.boolean(),
  /** Zestawienie czasu pracy firmy dla płac (K-11): `timesheets.export` w zakresie całej firmy. */
  exportTimesheets: z.boolean(),
  /** Koszty pracy i przekazywanie sum do FynraFinance (K-19): `labor_costs.manage` w zakresie całej firmy. */
  manageLaborCosts: z.boolean(),
});
export type Capabilities = z.infer<typeof Capabilities>;

export const Me = z.object({
  account: z.object({
    id: z.string(),
    /** `null` w trybie wsparcia: operator nie ma konta w firmie. */
    email: z.string().nullable(),
  }),
  employee: z.object({
    id: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    fullName: z.string(),
    jobTitle: z.string().nullable(),
  }),
  organization: z.object({
    id: z.string(),
    name: z.string(),
  }),
  /** Aplikacje osoby z `GET /core/v1/me` do przełącznika aplikacji (ADR-0118). */
  apps: z.object({
    products: z.array(z.string()),
    portal: z.boolean(),
  }),
  /** Tryb wsparcia (ADR-0119): operator Monorise ogląda dane firmy do końca zgody Ownera. Dla osób z firmy `null`. */
  support: z.object({ expiresAt: z.iso.datetime() }).nullable(),
  capabilities: Capabilities,
});
export type Me = z.infer<typeof Me>;

export * from "./documents.js";
export * from "./labor-costs.js";
export * from "./leave.js";
export * from "./people.js";
export * from "./permissions.js";
export * from "./reports.js";
export * from "./timesheets.js";
