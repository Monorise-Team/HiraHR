/**
 * Kontrakt raportów kadrowych HiraHR (`GET /api/v1/reports/workforce`): roczne zestawienie stanu
 * zatrudnienia, przyjęć, odejść, rotacji i nieobecności w zasięgu uprawnień pytającej osoby.
 * Odpowiedź nigdy nie zawiera imion, nazwisk ani identyfikatorów pracowników.
 */
import { z } from "zod";
import { LeaveType } from "./leave.js";
import { ContractType, IsoDate } from "./people.js";
import { TimesheetMonthKey } from "./timesheets.js";

const Uuid = z.string().uuid();
const Count = z.number().int().min(0);

export const WorkforceReportAbsenceByType = z.object({
  type: LeaveType,
  days: Count,
});
export type WorkforceReportAbsenceByType = z.infer<typeof WorkforceReportAbsenceByType>;

export const WorkforceReportMonth = z.object({
  month: TimesheetMonthKey,
  /** Osoby zatrudnione w ostatnim dniu miesiąca (albo w dniu `asOf` dla bieżącego miesiąca). */
  headcount: Count,
  /** Zatrudnienia rozpoczęte w tym miesiącu (nie później niż `asOf`). */
  started: Count,
  /** Zatrudnienia zakończone w tym miesiącu (ostatni dzień nie później niż `asOf`). */
  ended: Count,
  /** Dni robocze zatwierdzonych nieobecności; `null` bez uprawnień do urlopów. */
  absenceDays: Count.nullable(),
  /** Rozbicie według rodzaju nieobecności; tylko przy `leave.manage` w zakresie całej firmy. */
  absenceDaysByType: z.array(WorkforceReportAbsenceByType).nullable(),
});
export type WorkforceReportMonth = z.infer<typeof WorkforceReportMonth>;

export const WorkforceReportTotals = z.object({
  started: Count,
  ended: Count,
  /** Średnia arytmetyczna z `months[].headcount`, zaokrąglona do jednego miejsca po przecinku. */
  averageHeadcount: z.number().min(0),
  /** Odejścia podzielone przez średni stan zatrudnienia (%), jedno miejsce po przecinku; `null`, gdy średnia to 0. */
  turnoverPercent: z.number().min(0).nullable(),
  absenceDays: Count.nullable(),
  absenceDaysByType: z.array(WorkforceReportAbsenceByType).nullable(),
});
export type WorkforceReportTotals = z.infer<typeof WorkforceReportTotals>;

export const WorkforceReportContractTypeCount = z.object({
  type: ContractType,
  count: Count,
});
export type WorkforceReportContractTypeCount = z.infer<typeof WorkforceReportContractTypeCount>;

export const WorkforceReportUnitCount = z.object({
  /** `null` oznacza osobę bez żadnej jednostki w katalogu Core. */
  unitId: Uuid.nullable(),
  count: Count,
});
export type WorkforceReportUnitCount = z.infer<typeof WorkforceReportUnitCount>;

export const WorkforceReport = z.object({
  year: z.number().int().min(2000),
  /** Dzień, na który wyliczony jest stan końcowy (31 grudnia roku albo dzisiejszy dzień w Polsce). */
  asOf: IsoDate,
  unitId: Uuid.nullable(),
  months: z.array(WorkforceReportMonth),
  totals: WorkforceReportTotals,
  /** Osoby zatrudnione na dzień `asOf` według rodzaju umowy. */
  byContractType: z.array(WorkforceReportContractTypeCount),
  /** Osoby zatrudnione na dzień `asOf` według dzisiejszych jednostek (osoba w dwóch jednostkach liczy się w obu). */
  byUnit: z.array(WorkforceReportUnitCount),
  /** Aktywne osoby w zasięgu bez żadnej umowy w HiraHR. */
  withoutContract: Count,
});
export type WorkforceReport = z.infer<typeof WorkforceReport>;

export const WorkforceReportQuery = z.object({
  year: z.preprocess(
    (value) => (typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value),
    z
      .number({ error: "Podaj rok jako liczbę całkowitą" })
      .int("Rok musi być liczbą całkowitą")
      .min(2000, "Raport jest dostępny od 2000 roku"),
  ),
  unitId: Uuid.optional(),
});
export type WorkforceReportQuery = z.input<typeof WorkforceReportQuery>;
