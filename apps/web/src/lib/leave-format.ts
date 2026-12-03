import type { LeaveType } from "@hirahr/contracts";

/** Polskie nazwy rodzajów nieobecności (Kodeks pracy). */
export const LEAVE_TYPE_LABELS: Record<LeaveType, string> = {
  VACATION: "Urlop wypoczynkowy",
  ON_DEMAND: "Urlop na żądanie",
  OCCASIONAL: "Urlop okolicznościowy",
  CHILDCARE: "Opieka nad dzieckiem",
  SICK: "Zwolnienie lekarskie",
  UNPAID: "Urlop bezpłatny",
  OTHER: "Inna nieobecność",
};

/** „1 dzień”, „5 dni” (po polsku tylko jeden dzień ma inną formę). */
export function formatDays(value: number): string {
  return Math.abs(value) === 1 ? `${value} dzień` : `${value} dni`;
}

/** „1 dzień pracy”, „5 dni pracy”. */
export function formatWorkingDays(value: number): string {
  return `${formatDays(value)} pracy`;
}

function formatPolishDate(value: string): string {
  const date = new Date(`${value}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(
    date,
  );
}

/** Dzień i miesiąc, np. „14 sierpnia”. */
export function formatPolishDayAndMonth(value: string): string {
  const date = new Date(`${value}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "long", timeZone: "UTC" }).format(date);
}

/** Okres nieobecności, np. „4 sierpnia 2098”, „4 sierpnia – 8 sierpnia 2098” albo przez przełom roku. */
export function formatLeavePeriod(startDate: string, endDate: string): string {
  if (startDate === endDate) return formatPolishDate(startDate);
  if (startDate.slice(0, 4) === endDate.slice(0, 4)) {
    return `${formatPolishDayAndMonth(startDate)} – ${formatPolishDate(endDate)}`;
  }
  return `${formatPolishDate(startDate)} – ${formatPolishDate(endDate)}`;
}
