import { createHash } from "node:crypto";
import type { DocumentContentType, DocumentStorageUsage, StorageUsageState } from "@hirahr/contracts";
import type { StorageAllowance } from "@monorise-team/sdk";
import type { NextRequest } from "next/server";
import { ApiFailure } from "./api";
import { MULTIPART_CONTENT_LENGTH_OVERHEAD_BYTES } from "./config";

export { MULTIPART_CONTENT_LENGTH_OVERHEAD_BYTES };

/** Maksymalna długość nazwy pliku w jednostkach kodu UTF-16 (zgodna z CHECK 1–255 w bazie). */
export const MAX_DOCUMENT_FILE_NAME_LENGTH = 255;

/** Maksymalna długość tytułu dokumentu (zgodna z CHECK 1–200 w bazie). */
export const MAX_DOCUMENT_TITLE_LENGTH = 200;

/** Domyślna nazwa pliku, gdy oczyszczona nazwa okaże się pusta. */
export const FALLBACK_DOCUMENT_FILE_NAME = "plik";

/** Domyślny tytuł dokumentu, gdy z nazwy pliku nic nie zostanie. */
export const FALLBACK_DOCUMENT_TITLE = "Dokument";

const INLINE_DOCUMENT_TYPES = new Set<string>([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const ZIP_OFFICE_EXTENSIONS: Readonly<Record<string, DocumentContentType>> = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
};

/** Zwraca `true` wyłącznie dla PDF i czterech bezpiecznych formatów obrazów wyświetlanych w linii. */
export function isInlineDocumentContentType(contentType: string): boolean {
  return INLINE_DOCUMENT_TYPES.has(contentType);
}

/**
 * Rozpoznaje dozwolony typ MIME dokumentu po bajtach magicznych (ignoruje typ zadeklarowany przez klienta):
 * - PDF (`%PDF-`), PNG, JPEG, GIF87a/GIF89a, WebP,
 * - formaty biurowe oparte na ZIP (`PK\x03\x04`): DOCX, XLSX, ODT, ODS (rozróżniane po rozszerzeniu nazwy pliku).
 * Nieobsługiwane formaty (HTML, SVG, pliki wykonywalne, zwykły tekst itp.) zwracają `null`.
 */
export function detectDocumentContentType(bytes: Uint8Array, fileName?: string): DocumentContentType | null {
  // PDF: %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return "application/pdf";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a lub GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF + 4 bajty rozmiaru + WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  // ZIP-based Office / OpenDocument: PK\x03\x04 + rozpoznane rozszerzenie
  if (
    fileName &&
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    const clean = sanitizeDocumentFileName(fileName).toLowerCase();
    const dot = clean.lastIndexOf(".");
    if (dot > 0) {
      const ext = clean.slice(dot);
      const officeType = ZIP_OFFICE_EXTENSIONS[ext];
      if (officeType) return officeType;
    }
  }

  return null;
}

function isDisallowedFileNameChar(code: number): boolean {
  return (
    code <= 0x1f || // C0
    (code >= 0x7f && code <= 0x9f) || // DEL + C1
    code === 0x061c || // Arabic Letter Mark (bidi)
    (code >= 0x200b && code <= 0x200f) || // Zero-width (U+200B–U+200D) + LRM/RLM (U+200E–U+200F)
    code === 0x2028 || // Line Separator
    code === 0x2029 || // Paragraph Separator
    (code >= 0x202a && code <= 0x202e) || // Bidi embeddings/overrides
    (code >= 0x2066 && code <= 0x2069) || // Bidi isolates
    code === 0xfeff // Zero Width No-Break Space / BOM
  );
}

function truncateUtf16Safe(value: string, maxCodeUnits: number): string {
  if (value.length <= maxCodeUnits) return value;
  let end = maxCodeUnits;
  // Nie przecinaj pary surogatów (wysoki surogat: 0xD800–0xDBFF)
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end).trimEnd();
}

/**
 * Oczyszcza nazwę pliku od użytkownika:
 * 1. naprawa osieroconych surogatów UTF-16 (`toWellFormed`) i normalizacja NFC,
 * 2. część po ostatnim `/` lub `\`,
 * 3. usunięcie znaków sterujących (C0, C1, U+2028/2029), zerowej szerokości (U+200B–200D, U+FEFF)
 *    oraz znaków kierunku tekstu bidi (U+061C, U+200E–200F, U+202A–202E, U+2066–2069),
 * 4. zbicie białych znaków i przycięcie,
 * 5. usunięcie wiodących kropek,
 * 6. przycięcie do 255 jednostek kodu UTF-16 bez rozcinania pary surogatów,
 * 7. domyślna nazwa `plik`, gdy nic nie zostało.
 */
export function sanitizeDocumentFileName(rawName: string): string {
  let name = rawName.toWellFormed().normalize("NFC");
  const lastSeparator = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  if (lastSeparator !== -1) {
    name = name.slice(lastSeparator + 1);
  }

  let cleaned = "";
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (!isDisallowedFileNameChar(code)) {
      cleaned += name[i]!;
    }
  }

  let result = cleaned.replace(/\s+/g, " ").trim();
  while (result.startsWith(".")) {
    result = result.replace(/^\.+/, "").trim();
  }
  if (result.length > MAX_DOCUMENT_FILE_NAME_LENGTH) {
    // Za długą nazwę przycinamy przed rozszerzeniem, żeby `.docx` albo `.pdf` zostało (typ pliku i pobieranie)
    const extension = /\.[A-Za-z0-9]{1,15}$/.exec(result)?.[0] ?? "";
    const stem = result.slice(0, result.length - extension.length);
    result = `${truncateUtf16Safe(stem, MAX_DOCUMENT_FILE_NAME_LENGTH - extension.length).trimEnd()}${extension}`;
  }
  return result.length > 0 ? result : FALLBACK_DOCUMENT_FILE_NAME;
}

/**
 * Nagłówki bezpieczeństwa treści dokumentu: zawsze `nosniff`, `no-store` (akta nie trafiają do pamięci
 * przeglądarki, każde otwarcie jest w dzienniku) i zakaz osadzania. PDF otwierany w karcie nie może mieć
 * `sandbox`, bo wbudowana przeglądarka PDF w Chromium jest wtyczką, którą `sandbox` blokuje.
 */
export function documentContentHeaders(contentType: string, inline: boolean): Record<string, string> {
  let policy = "default-src 'none'; sandbox; frame-ancestors 'none'";
  if (inline && contentType === "application/pdf") {
    policy =
      "default-src 'none'; object-src 'self'; img-src 'self' data: blob:; style-src 'unsafe-inline'; frame-ancestors 'none'";
  } else if (inline && contentType.startsWith("image/")) {
    policy = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'";
  }
  return {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": policy,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-store",
  };
}

/** Domyślny tytuł dokumentu na podstawie oczyszczonej nazwy pliku bez ostatniego rozszerzenia. */
export function titleFromFileName(rawFileName: string): string {
  const safe = sanitizeDocumentFileName(rawFileName);
  const dot = safe.lastIndexOf(".");
  const base = (dot > 0 ? safe.slice(0, dot) : safe).trim();
  const truncated = truncateUtf16Safe(base, MAX_DOCUMENT_TITLE_LENGTH);
  return truncated.length > 0 ? truncated : FALLBACK_DOCUMENT_TITLE;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value.toWellFormed()).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Buduje nagłówek `Content-Disposition`:
 * - `inline` wyłącznie dla PDF, PNG, JPEG, GIF i WebP; `attachment` dla pozostałych typów,
 * - `filename="<ASCII z zamianą spoza ASCII, cudzysłowów i ukośników odwrotnych na _>"`,
 * - `filename*=UTF-8''<kodowanie procentowe RFC 5987>`.
 */
export function buildContentDisposition(fileName: string, contentType: string): string {
  const safeName = fileName.toWellFormed();
  const disposition = isInlineDocumentContentType(contentType) ? "inline" : "attachment";
  let asciiFallback = "";
  for (const ch of safeName) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || code > 0x7e || ch === '"' || ch === "\\") {
      asciiFallback += "_";
    } else {
      asciiFallback += ch;
    }
  }
  if (!asciiFallback) {
    asciiFallback = FALLBACK_DOCUMENT_FILE_NAME;
  }
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(safeName)}`;
}

/** Oblicza skrót SHA-256 (64 małe znaki szesnastkowe) zawartości pliku. */
export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Buduje wspólny prefiks obiektów firmy w magazynie S3 (używany też przy usuwaniu danych firmy). */
export function buildOrganizationDocumentsPrefix(organizationId: string): string {
  const trimmed = organizationId.trim();
  if (!trimmed || trimmed.includes("/")) {
    throw new Error("Nieprawidłowy identyfikator firmy w prefiksie magazynu");
  }
  return `documents/${trimmed}/`;
}

/** Buduje klucz obiektu w magazynie S3 bez nazwy pliku od użytkownika. */
export function buildDocumentStorageKey(params: {
  organizationId: string;
  employeeId: string;
  documentId: string;
}): string {
  return `${buildOrganizationDocumentsPrefix(params.organizationId)}${params.employeeId}/${params.documentId}`;
}

/** Zwraca ścieżkę API do pobierania zawartości dokumentu. */
export function documentContentUrl(documentId: string): string {
  return `/api/v1/documents/${documentId}/content`;
}

/**
 * Wylicza stan miejsca firmy (`OK`, `WARNING` od 80%, `FULL` od 100%) z plików HiraHR i przydziału z Core.
 * Bez przydziału (Core nie odpowiada) zna tylko pliki HiraHR, więc limit jest pusty, a stan to `OK`.
 */
export function computeStorageUsage(
  documentsBytes: number,
  allowance: Pick<StorageAllowance, "limitBytes" | "otherProductsBytes"> | null,
  maxFileBytes: number,
): DocumentStorageUsage {
  const documents = Math.max(0, documentsBytes);
  if (allowance === null) {
    return { usedBytes: documents, quotaBytes: null, maxFileBytes, usedRatio: 0, state: "OK" };
  }
  const usedBytes = documents + allowance.otherProductsBytes;
  const quotaBytes = allowance.limitBytes;
  const usedRatio = quotaBytes > 0 ? usedBytes / quotaBytes : 1;
  const state: StorageUsageState = usedRatio >= 1 ? "FULL" : usedRatio >= 0.8 ? "WARNING" : "OK";
  return { usedBytes, quotaBytes, maxFileBytes, usedRatio, state };
}

/** Formatuje komunikat błędu 409 `STORAGE_QUOTA_EXCEEDED` z limitem firmy w GB. */
export function formatStorageLimitMessage(limitBytes: number): string {
  const limit = new Intl.NumberFormat("pl-PL", { maximumFractionDigits: 2 }).format(limitBytes / 1024 ** 3);
  return `Firma wykorzystała miejsce na pliki (${limit} GB). Usuń niepotrzebne pliki albo poproś Ownera o więcej miejsca.`;
}

/** Formatuje komunikat błędu 413 `PAYLOAD_TOO_LARGE` z limitem rozmiaru pliku w MB. */
export function formatMaxFileLimitMessage(maxFileBytes: number): string {
  const mb = maxFileBytes / (1024 * 1024);
  if (Number.isInteger(mb)) {
    return `Plik jest większy niż ${mb} MB`;
  }
  const formatted = new Intl.NumberFormat("pl-PL", {
    maximumFractionDigits: mb >= 0.1 ? 1 : 3,
  }).format(mb);
  return `Plik jest większy niż ${formatted} MB`;
}

/**
 * Sprawdza nagłówek `If-None-Match` (porównanie słabe RFC 9110: `*`, `"<etag>"`, `W/"<etag>"`, listy po przecinku).
 */
export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const normalizedTarget = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const rawPart of trimmed.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const candidate = part.startsWith("W/") ? part.slice(2) : part;
    if (candidate === normalizedTarget) {
      return true;
    }
  }
  return false;
}

/**
 * Czyta strumień `multipart/form-data` z licznikiem bajtów i natychmiast przerywa kodem `413 PAYLOAD_TOO_LARGE`
 * po przekroczeniu `maxBodyBytes` (chroni również żądania chunked / HTTP/2 bez `Content-Length`).
 */
export async function readBoundedMultipartBody(
  request: NextRequest,
  maxBodyBytes: number,
  maxFileBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const body = request.body;
  if (!body) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawna treść multipart/form-data");
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", formatMaxFileLimitMessage(maxFileBytes));
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawna treść multipart/form-data");
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}
