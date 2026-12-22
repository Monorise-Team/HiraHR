/**
 * Kontrakt ewidencji czasu pracy (K-11, ADR-0122): miesiące zatwierdzone w TimoTime, z rodzajem nieobecności
 * z wniosków HiraHR, oraz zestawienie miesiąca firmy dla płac. HiraHR niczego tu nie liczy ani nie zmienia:
 * dni i sumy przychodzą gotowe ze zdarzenia `timotime.timesheet.approved`.
 */
import { z } from "zod";
import { LeaveType } from "./leave.js";
import { IsoDate } from "./people.js";

const Uuid = z.string().uuid();
const Minutes = z.number().int().min(0);

/** Miesiąc kalendarzowy `RRRR-MM`. */
export const TimesheetMonthKey = z
  .string()
  .regex(/^20\d{2}-(0[1-9]|1[0-2])$/, "Miesiąc musi mieć format RRRR-MM, np. 2026-11");
export type TimesheetMonthKey = z.infer<typeof TimesheetMonthKey>;

/**
 * - `APPROVED`: miesiąc zatwierdzony w TimoTime, liczby obowiązują,
 * - `REOPENED`: miesiąc otwarty ponownie do poprawki; liczby są z poprzedniego zatwierdzenia i już nie obowiązują.
 */
export const TIMESHEET_STATES = ["APPROVED", "REOPENED"] as const;
export const TimesheetState = z.enum(TIMESHEET_STATES);
export type TimesheetState = (typeof TIMESHEET_STATES)[number];

export const TimesheetTotals = z.object({
  /** Czas pracy bez przerw. */
  workMinutes: Minutes,
  /** Norma z wymiaru pracy i kalendarza firmy. */
  normMinutes: Minutes,
  /** Praca ponad normę w dni robocze. */
  overtimeMinutes: Minutes,
  /** Praca między 21:00 a 7:00. */
  nightMinutes: Minutes,
  /** Praca w dni wolne (np. niedziela, święto). */
  dayOffWorkMinutes: Minutes,
  /** Dni nieobecności, które byłyby dniami pracy. */
  absentDays: z.number().int().min(0).max(31),
});
export type TimesheetTotals = z.infer<typeof TimesheetTotals>;

export const EmployeeTimesheet = z.object({
  month: TimesheetMonthKey,
  state: TimesheetState,
  /** Numer zatwierdzenia: 1 za pierwszym razem, wyższy po ponownym otwarciu i zatwierdzeniu. */
  revision: z.number().int().min(1),
  approvedAt: z.string().nullable(),
  reopenedAt: z.string().nullable(),
  /** `null` tylko wtedy, gdy do HiraHR dotarło samo ponowne otwarcie, bez wcześniejszego zatwierdzenia. */
  totals: TimesheetTotals.nullable(),
});
export type EmployeeTimesheet = z.infer<typeof EmployeeTimesheet>;

export const EmployeeTimesheetDay = z.object({
  date: IsoDate,
  workMinutes: Minutes,
  normMinutes: Minutes,
  overtimeMinutes: Minutes,
  nightMinutes: Minutes,
  dayOff: z.boolean(),
  absent: z.boolean(),
  /**
   * Rodzaj nieobecności z zaakceptowanego wniosku HiraHR. `null`: brak nieobecności, brak wniosku w HiraHR albo
   * rodzaj, którego osoba pytająca nie widzi (np. zwolnienie lekarskie).
   */
  absenceType: LeaveType.nullable(),
});
export type EmployeeTimesheetDay = z.infer<typeof EmployeeTimesheetDay>;

export const EmployeeTimesheetDetails = EmployeeTimesheet.extend({ days: z.array(EmployeeTimesheetDay).max(31) });
export type EmployeeTimesheetDetails = z.infer<typeof EmployeeTimesheetDetails>;

export const TimesheetPerson = z.object({
  employeeId: Uuid,
  firstName: z.string(),
  lastName: z.string(),
});
export type TimesheetPerson = z.infer<typeof TimesheetPerson>;

/** Dlaczego osoba czeka: miesiąca nikt jeszcze nie zatwierdził albo otwarto go ponownie do poprawki. */
export const TIMESHEET_WAITING_REASONS = ["NOT_APPROVED", "REOPENED"] as const;
export const TimesheetWaitingReason = z.enum(TIMESHEET_WAITING_REASONS);
export type TimesheetWaitingReason = (typeof TIMESHEET_WAITING_REASONS)[number];

export const CompanyTimesheetMonth = z.object({
  month: TimesheetMonthKey,
  previousMonth: TimesheetMonthKey,
  /** `null`, gdy następny miesiąc jeszcze się nie skończył. */
  nextMonth: TimesheetMonthKey.nullable(),
  approved: z.array(
    z.object({
      person: TimesheetPerson,
      revision: z.number().int().min(1),
      approvedAt: z.string(),
      totals: TimesheetTotals,
    }),
  ),
  waiting: z.array(z.object({ person: TimesheetPerson, reason: TimesheetWaitingReason })),
});
export type CompanyTimesheetMonth = z.infer<typeof CompanyTimesheetMonth>;

/** `SUMMARY`: jeden wiersz na osobę (także czekające), `DAYS`: jeden wiersz na dzień zatwierdzonych osób. */
export const TimesheetExportQuery = z.object({ rows: z.enum(["SUMMARY", "DAYS"]).default("SUMMARY") });
export type TimesheetExportQuery = z.infer<typeof TimesheetExportQuery>;
