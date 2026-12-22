import type { TimesheetTotals } from "@hirahr/client";
import { formatDays, todayInPoland } from "./leave-ui";

/** Miesiąc `RRRR-MM` po polsku, np. „październik 2026”. */
export function formatMonthKey(month: string): string {
  return new Intl.DateTimeFormat("pl-PL", { month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${month}-01T12:00:00Z`),
  );
}

/** Sąsiedni miesiąc, np. `2026-01` i `-1` daje `2025-12`. */
export function shiftMonthKey(month: string, delta: number): string {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + delta);
  return date.toISOString().slice(0, 7);
}

/** Ostatni zakończony miesiąc według polskiego dnia: tylko taki można zatwierdzić i oddać do płac. */
export function lastEndedMonth(now: Date = new Date()): string {
  return shiftMonthKey(todayInPoland(now).slice(0, 7), -1);
}

/** Czas z minut, np. „7 h 30 min”, „168 h”, „45 min”, „0 h”. */
export function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (rest === 0) return `${hours} h`;
  return hours === 0 ? `${rest} min` : `${hours} h ${rest} min`;
}

/** Sumy miesiąca w jednym zdaniu; zerowe nadgodziny, noce i nieobecności pomijamy. */
export function summarizeTotals(totals: TimesheetTotals): string {
  return [
    `${formatMinutes(totals.workMinutes)} pracy z ${formatMinutes(totals.normMinutes)} normy`,
    totals.overtimeMinutes > 0 ? `nadgodziny ${formatMinutes(totals.overtimeMinutes)}` : null,
    totals.nightMinutes > 0 ? `w nocy ${formatMinutes(totals.nightMinutes)}` : null,
    totals.dayOffWorkMinutes > 0 ? `w dni wolne ${formatMinutes(totals.dayOffWorkMinutes)}` : null,
    totals.absentDays > 0 ? `nieobecność ${formatDays(totals.absentDays)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** „1 osoba czeka”, „3 osoby czekają”, „12 osób czeka”. */
export function formatWaitingPeople(count: number): string {
  if (count === 1) return "1 osoba czeka";
  const lastDigit = count % 10;
  const lastTwo = count % 100;
  const few = lastDigit >= 2 && lastDigit <= 4 && (lastTwo < 12 || lastTwo > 14);
  return few ? `${count} osoby czekają` : `${count} osób czeka`;
}
