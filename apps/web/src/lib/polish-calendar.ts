/**
 * Liczenie dni pracy według tygodniowego wymiaru pracy z MonoriseCore (`{ 1: minuty, …, 7: minuty }`) i kalendarza
 * dni wolnych firmy z Core (święta ustawowe i dni wolne firmy, ADR-0107). Święta liczy tylko Core.
 */

/** Tygodniowy wymiar pracy: minuty pracy w dniu tygodnia ISO (1 = poniedziałek … 7 = niedziela). */
export type WeeklySchedule = Partial<Record<1 | 2 | 3 | 4 | 5 | 6 | 7, number>>;

/** Bez wymiaru z Core przyjmujemy pełny etat od poniedziałku do piątku. */
export const DEFAULT_WEEKLY_SCHEDULE: WeeklySchedule = { 1: 480, 2: 480, 3: 480, 4: 480, 5: 480 };

function iso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function addDays(value: string, days: number): string {
  const date = utcDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return iso(date);
}

function isoWeekday(value: string): 1 | 2 | 3 | 4 | 5 | 6 | 7 {
  const day = utcDate(value).getUTCDay();
  return (day === 0 ? 7 : day) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
}

/** Wymiar pracy z Core, a bez niego (albo przy samych zerach) pełny etat. */
function effectiveSchedule(schedule: WeeklySchedule | null): WeeklySchedule {
  return schedule && Object.values(schedule).some((minutes) => (minutes ?? 0) > 0) ? schedule : DEFAULT_WEEKLY_SCHEDULE;
}

/** Minuty pracy z wymiaru w danym dniu (`RRRR-MM-DD`), bez patrzenia na dni wolne firmy. */
export function scheduledMinutes(date: string, schedule: WeeklySchedule | null): number {
  return effectiveSchedule(schedule)[isoWeekday(date)] ?? 0;
}

export interface WorkingDaysResult {
  /** Liczba dni pracy w okresie (dni z wymiarem pracy > 0, bez świąt). */
  readonly workingDays: number;
  /** Święta przypadające w dni, które byłyby dniami pracy. */
  readonly holidays: readonly string[];
}

/**
 * Dni pracy między datami włącznie: dzień z wymiarem pracy większym od zera i niebędący dniem wolnym firmy
 * (święta ustawowe i dni wolne firmy z kalendarza Core, ADR-0107).
 * Okres najwyżej 400 dni (wniosek o urlop jest roczny), dłuższy daje błąd.
 */
export function countWorkingDays(
  from: string,
  to: string,
  schedule: WeeklySchedule | null,
  daysOff: ReadonlySet<string>,
): WorkingDaysResult {
  const plan = effectiveSchedule(schedule);
  const start = utcDate(from);
  const end = utcDate(to);
  const span = Math.round((end.getTime() - start.getTime()) / 86_400_000);
  if (span < 0) return { workingDays: 0, holidays: [] };
  if (span > 400) throw new Error("Okres jest za długi do policzenia dni pracy");
  let workingDays = 0;
  const holidays: string[] = [];
  for (let offset = 0; offset <= span; offset++) {
    const day = addDays(from, offset);
    if ((plan[isoWeekday(day)] ?? 0) <= 0) continue;
    if (daysOff.has(day)) {
      holidays.push(day);
      continue;
    }
    workingDays++;
  }
  return { workingDays, holidays };
}
