import type {
  LaborCostContractGroup,
  LaborCostMissingReason,
  LaborCostProject,
  LaborCostPublication,
  LaborCostUnit,
} from "@hirahr/client";
import { formatDateTime } from "./people-ui";

/** Dlaczego kosztu osoby nie ma w sumach (`LABOR_COST_MISSING_REASONS`). */
export const MISSING_REASON_LABELS: Record<LaborCostMissingReason, string> = {
  NO_CONTRACT: "Brak umowy w tym miesiącu",
  NO_SALARY: "Umowa bez wynagrodzenia",
  FOREIGN_CURRENCY: "Wynagrodzenie w obcej walucie",
  NO_APPROVED_MONTH: "Miesiąc bez zatwierdzenia w TimoTime",
  OVERLAPPING_CONTRACTS: "Stawka godzinowa i druga umowa w tych samych dniach",
};

export const SURCHARGE_GROUP_LABELS: Record<LaborCostContractGroup, string> = {
  EMPLOYMENT: "umowy o pracę",
  MANDATE: "umowy zlecenia",
  SPECIFIC_TASK: "umowy o dzieło",
};

/** Kwota z groszy, np. „7 900,00 zł”. */
export function formatMinor(amountMinor: number): string {
  return new Intl.NumberFormat("pl-PL", { style: "currency", currency: "PLN" }).format(amountMinor / 100);
}

/** „1 osoba”, „3 osoby”, „12 osób”. */
export function formatPeopleCount(count: number): string {
  if (count === 1) return "1 osoba";
  const lastDigit = count % 10;
  const lastTwo = count % 100;
  const few = lastDigit >= 2 && lastDigit <= 4 && (lastTwo < 12 || lastTwo > 14);
  return `${count} ${few ? "osoby" : "osób"}`;
}

/** „Bez 2 osób, brakuje danych”; `null`, gdy niczego nie brakuje. */
export function formatMissingCount(count: number): string | null {
  if (count === 0) return null;
  return `Bez ${count} ${count === 1 ? "osoby" : "osób"}, brakuje danych`;
}

export function laborCostUnitName(unit: Pick<LaborCostUnit, "unitId" | "name">): string {
  return unit.name ?? (unit.unitId === null ? "Cała firma, bez jednostki" : "Nieznana jednostka");
}

export function laborCostProjectName(project: Pick<LaborCostProject, "kind" | "name">): string {
  if (project.kind === "OTHER_PROJECTS") return "Inne projekty";
  if (project.kind === "OUTSIDE_PROJECTS") return "Poza projektami";
  return project.name ?? "Nieznany projekt";
}

/** Kiedy i kto przekazał miesiąc, np. „2 gru 2026, 10:15, Ewa Kadrowa”. */
export function formatPublication(publication: LaborCostPublication): string {
  return `${formatDateTime(publication.publishedAt)}, ${publication.publishedBy}`;
}

/** Procent z API (`20.48`) do pola po polsku (`20,48`). */
export function percentToField(value: string | null): string {
  return value?.replace(".", ",") ?? "";
}

/** Procent z pola do API; puste pole to brak narzutu. */
export function percentFromField(value: string): string | null {
  const normalized = value.replace("%", "").trim().replace(",", ".");
  return normalized === "" ? null : normalized;
}
