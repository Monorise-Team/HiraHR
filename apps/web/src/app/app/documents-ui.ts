import {
  DOCUMENT_CATEGORIES,
  type DocumentCategory,
  type DocumentRetention,
  type DocumentStorageUsage,
  type EmployeeDocument,
} from "@hirahr/client";
import { formatDate } from "./people-ui";

/** Polskie nazwy części akt osobowych (rozporządzenie o dokumentacji pracowniczej) i dokumentów dodatkowych. */
export const DOCUMENT_CATEGORY_LABELS: Readonly<Record<DocumentCategory, string>> = {
  A: "Część A — dokumenty z ubiegania się o zatrudnienie",
  B: "Część B — nawiązanie stosunku pracy i przebieg zatrudnienia",
  C: "Część C — ustanie zatrudnienia",
  D: "Część D — odpowiedzialność porządkowa i inne kary",
  E: "Część E — kontrola trzeźwości i obecności środków działających podobnie do alkoholu",
  OTHER: "Dokumenty dodatkowe",
};

/** Skrócone nazwy części (np. etykiety filtrów i podsumowań). */
export const DOCUMENT_CATEGORY_SHORT_LABELS: Readonly<Record<DocumentCategory, string>> = {
  A: "Część A",
  B: "Część B",
  C: "Część C",
  D: "Część D",
  E: "Część E",
  OTHER: "Dodatkowe",
};

/** Rozszerzenia podpowiadane w systemowym oknie wyboru pliku. */
export const DOCUMENT_FILE_ACCEPT = ".pdf,.png,.jpg,.jpeg,.gif,.webp,.docx,.xlsx,.odt,.ods";

const INLINE_TYPES = new Set(["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Czy dokument otwiera się w przeglądarce (`inline`), zamiast pobierać się jako załącznik. */
export function isInlineDocumentType(contentType: string): boolean {
  return INLINE_TYPES.has(contentType);
}

const ONE_KB = 1024;
const ONE_MB = 1024 * 1024;
const ONE_GB = 1024 * 1024 * 1024;

function formatPlNumber(value: number, maximumFractionDigits: number): string {
  return new Intl.NumberFormat("pl-PL", {
    minimumFractionDigits: 0,
    maximumFractionDigits,
  }).format(value);
}

/** Formatuje rozmiar pliku po polsku (`pl-PL`), np. `512 B`, `340 kB`, `1,2 MB`, `1 GB`. */
export function formatFileSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < ONE_KB) {
    return `${Math.round(safe)} B`;
  }
  if (safe < ONE_MB) {
    const kb = safe / ONE_KB;
    return `${formatPlNumber(kb, kb < 10 ? 1 : 0)} kB`;
  }
  if (safe < ONE_GB) {
    return `${formatPlNumber(safe / ONE_MB, 1)} MB`;
  }
  return `${formatPlNumber(safe / ONE_GB, 2)} GB`;
}

/** Proponuje tytuł dokumentu na podstawie nazwy wybranego pliku bez ostatniego rozszerzenia. */
export function suggestTitleFromFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) return "";
  const lastSeparator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const baseName = lastSeparator !== -1 ? trimmed.slice(lastSeparator + 1) : trimmed;
  const dot = baseName.lastIndexOf(".");
  const withoutExt = (dot > 0 ? baseName.slice(0, dot) : baseName).replace(/\s+/g, " ").trim();
  return withoutExt.slice(0, 200);
}

export interface RetentionDisplay {
  readonly text: string;
  readonly tone: "neutral" | "warning";
}

/** Zwraca opis terminu przechowywania akt osobowych po polsku (art. 94 pkt 9b KP). */
export function formatRetention(retention: DocumentRetention): RetentionDisplay {
  if (retention.reason === "EMPLOYED") {
    return {
      text: "Zatrudnienie trwa — 10-letni okres przechowywania akt liczy się od końca roku, w którym ustanie stosunek pracy.",
      tone: "neutral",
    };
  }
  if (retention.reason === "NO_EMPLOYMENT_CONTRACT") {
    return {
      text: "Brak umowy o pracę w kartotece — 10-letni termin przechowywania z Kodeksu pracy nie dotyczy.",
      tone: "neutral",
    };
  }
  const untilLabel = formatDate(retention.until);
  const endLabel = formatDate(retention.employmentEndDate);
  if (retention.expired) {
    return {
      text: `Minął termin przechowywania akt (${untilLabel}; zatrudnienie zakończone ${endLabel}).`,
      tone: "warning",
    };
  }
  return {
    text: `Przechowywanie akt do ${untilLabel} (10 lat od końca roku ustania zatrudnienia, ${endLabel}).`,
    tone: "neutral",
  };
}

/** Tekst podsumowania miejsca na pliki firmy dla kadr. Bez limitu z Core pokazuje same dokumenty HiraHR. */
export function formatStorageUsageText(usage: DocumentStorageUsage): string {
  if (usage.quotaBytes === null) {
    return `Dokumenty w HiraHR: ${formatFileSize(usage.usedBytes)} · maks. plik ${formatFileSize(usage.maxFileBytes)}`;
  }
  const percent = Math.min(100, Math.round(usage.usedRatio * 100));
  return `Miejsce firmy we wszystkich aplikacjach: ${formatFileSize(usage.usedBytes)} z ${formatFileSize(usage.quotaBytes)} (${percent}%) · maks. plik ${formatFileSize(usage.maxFileBytes)}`;
}

export interface StorageBannerInfo {
  readonly tone: "warning" | "danger";
  readonly message: string;
}

/** Komunikat ostrzegawczy przy zbliżaniu się do limitu miejsca firmy (`WARNING` od 80%, `FULL` od 100%). */
export function formatStorageBanner(usage: DocumentStorageUsage): StorageBannerInfo | null {
  if (usage.quotaBytes === null) return null;
  if (usage.state === "FULL") {
    return {
      tone: "danger",
      message: `Firma wykorzystała miejsce na pliki (${formatFileSize(usage.quotaBytes)}). Usuń niepotrzebne pliki albo poproś Ownera o więcej miejsca.`,
    };
  }
  if (usage.state === "WARNING") {
    const percent = Math.min(100, Math.round(usage.usedRatio * 100));
    return {
      tone: "warning",
      message: `Firma wykorzystała ${percent}% miejsca na pliki we wszystkich aplikacjach (${formatFileSize(usage.usedBytes)} z ${formatFileSize(usage.quotaBytes)}).`,
    };
  }
  return null;
}

export interface DocumentCategoryGroup {
  readonly category: DocumentCategory;
  readonly label: string;
  readonly items: readonly EmployeeDocument[];
}

/** Grupuje dokumenty według części akt w stałej kolejności A–E oraz OTHER (pomija puste części). */
export function groupDocumentsByCategory(documents: readonly EmployeeDocument[]): DocumentCategoryGroup[] {
  const byCategory = new Map<DocumentCategory, EmployeeDocument[]>();
  for (const document of documents) {
    const list = byCategory.get(document.category) ?? [];
    list.push(document);
    byCategory.set(document.category, list);
  }
  const groups: DocumentCategoryGroup[] = [];
  for (const category of DOCUMENT_CATEGORIES) {
    const items = byCategory.get(category);
    if (items && items.length > 0) {
      groups.push({ category, label: DOCUMENT_CATEGORY_LABELS[category], items });
    }
  }
  return groups;
}
